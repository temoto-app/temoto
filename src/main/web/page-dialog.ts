/**
 * TODO 1404 (4 / 5): the page dialogs of the Web view (`alert` / `confirm` / `prompt` / `beforeunload`), pure policy.
 *
 * Every Web view has `Page.enable` on (the chrome shim), so Chromium shows no native dialog: the page just stops until someone answers over
 * CDP (spike 47, `docs/notes/wave120.md`). `WebViewHost` is that someone for every view, always:
 * - the tab the person is looking at: a band (alert: Close, confirm: OK / Cancel, beforeunload: Leave / Stay);
 * - a tab the person is not looking at, and the AI's tab: answered at once, only a log line is left;
 * - a flood from one page (more than `PAGE_DIALOG_FLOOD_LIMIT` in `PAGE_DIALOG_FLOOD_MS`): answered at once as well.
 * `beforeunload` is not a CDP dialog here (Electron closes it itself and emits `will-prevent-unload`), so it is decided synchronously there.
 */

export type PageDialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload'

/** Who would see the dialog: the person in front of the tab, nobody (a hidden tab), or the AI (its own tab, shown or not). */
export type PageDialogAudience = 'person' | 'hidden' | 'agent'

export const PAGE_DIALOG_FLOOD_LIMIT = 3
export const PAGE_DIALOG_FLOOD_MS = 10_000
export const PAGE_DIALOG_MESSAGE_MAX = 300

/** The `type` CDP reports, narrowed to the four it can be. Anything else is treated as the safest one (`prompt`: dismissed). */
export function pageDialogTypeOf(raw: unknown): PageDialogType {
  return raw === 'alert' || raw === 'confirm' || raw === 'beforeunload' ? raw : 'prompt'
}

/**
 * The automatic answer (true = accept: OK / leave the page). An alert has only OK. A confirm and a prompt are never confirmed on the person's
 * behalf. The AI's tab always leaves on `beforeunload` (its own navigation must not be blocked by the page); a tab nobody sees stays.
 */
export function autoAnswer(type: PageDialogType, audience: PageDialogAudience): boolean {
  if (type === 'alert') return true
  if (type === 'beforeunload') return audience === 'agent'
  return false
}

/** Whether the band should ask the person (a dialog the page can only reach a human with). `prompt` is never shown: Electron has no UI for it. */
export function asksPerson(type: PageDialogType, audience: PageDialogAudience): boolean {
  return audience === 'person' && type !== 'prompt'
}

/** One line, shortened, for the band. The page's text is shown (React escapes it) and is never logged. */
export function sanitizeDialogMessage(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  return oneLine.length > PAGE_DIALOG_MESSAGE_MAX ? `${oneLine.slice(0, PAGE_DIALOG_MESSAGE_MAX)}…` : oneLine
}

/** Counts the dialogs one view asked the person about; the one past the limit within the window is answered without asking. */
export class DialogFlood {
  private readonly times: number[] = []

  /** Records a dialog at `now`; true if it is a flood (the caller answers it at once and does not ask). */
  record(now: number): boolean {
    while (this.times.length > 0 && now - (this.times[0] as number) > PAGE_DIALOG_FLOOD_MS) this.times.shift()
    const flood = this.times.length >= PAGE_DIALOG_FLOOD_LIMIT
    if (!flood) this.times.push(now)
    return flood
  }
}
