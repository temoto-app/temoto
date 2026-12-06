/**
 * TODO 1376 (review): which Web loads the person themself started. Only the human handlers (address-bar Enter, the load / reload buttons, a link
 * pressed in an answer, a row of History / Favorite, the context menu) call `markUserLoad(url)`; everything else (the AI's `openUrl`, a restored
 * tab, returning to a thread, a deep link, a trigger) never does. The load itself (`web.load`) calls `takeUserLoad(url)`, which is true at most
 * once per mark and only within a few seconds, so re-rendering the same selection never gets a second grant. Main re-checks the flag
 * (a single grant, short lived, never for a local page), so this table is only the renderer's half.
 */
const USER_LOAD_TTL_MS = 5_000

const marks = new Map<string, number>()

export function markUserLoad(url: string, now: number = Date.now()): void {
  marks.set(url, now)
}

/** True once for a marked URL within the window; the mark is spent either way. */
export function takeUserLoad(url: string, now: number = Date.now()): { readonly user: boolean } {
  const at = marks.get(url)
  marks.delete(url)
  return { user: at !== undefined && now - at >= 0 && now - at <= USER_LOAD_TTL_MS }
}

/** An AI / restored open of `url`: any earlier human mark for the same URL must not carry over. */
export function clearUserLoad(url: string): void {
  marks.delete(url)
}

export function resetUserLoadsForTest(): void {
  marks.clear()
}
