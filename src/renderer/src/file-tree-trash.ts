/**
 * Moving a Files tree row to the Trash (TODO 1394): the renderer's pure rules. The three entrances (the hover icon, the right-click item and the key) all
 * end in one function in `Sidebar.tsx` (`trashRow`); what they share lives here so a test can pin it.
 *
 * **Who may start it**: only a person, from a row of the tree itself. The key works only when the tree container is the focused element (the check is
 * `event.target === event.currentTarget` in `onListKeyDown`, so a text field, the viewer or the prompt box can never reach it), and only for the row the Files selection
 * highlights. main re-validates everything (`trashEntries`), so this file decides only what to *offer*.
 */
import type { FileEntry } from '@shared/types.js'
import { isReasonCode } from '@shared/reason.js'
import type { TrashEntriesResult, TrashOutcome } from '@shared/trash.js'
import type { NavKeyEvent } from './list-keys.js'

/** The row fields the rules read (a part of `TreeRow`). */
export interface TrashableRow {
  readonly entry: Pick<FileEntry, 'uri' | 'shortcut'>
  readonly more?: unknown
}

/**
 * Whether a row of the tree offers "Move to Trash". Not while searching (the rows are hits), not inside a view-only shortcut (the Trash itself, TODO 520),
 * not for a shortcut root (Downloads, the home ...) and not for a "... N more" row. main refuses the protected places anyway.
 */
export function canTrashRow(row: TrashableRow, ctx: { readonly searching: boolean; readonly readOnly: boolean }): boolean {
  if (ctx.searching || ctx.readOnly) return false
  if (row.more !== undefined) return false
  return row.entry.shortcut === undefined
}

/**
 * The trash keys: Delete, and Backspace with Command (Finder's Command + Delete). Nothing else: no other modifier, not while an IME is composing.
 * Plain Backspace never trashes (it is what a text field uses to delete a character).
 */
export function isTrashKey(event: NavKeyEvent & { readonly repeat?: boolean }): boolean {
  // A held key repeats keydown: only the first press counts (the repeats would call the Trash again on a row that is already gone).
  if (event.repeat === true) return false
  if (event.isComposing === true || event.nativeEvent?.isComposing === true || event.keyCode === 229) return false
  if (event.ctrlKey === true || event.altKey === true || event.shiftKey === true) return false
  if (event.key === 'Delete') return event.metaKey !== true
  return event.key === 'Backspace' && event.metaKey === true
}

/**
 * The row the key acts on: the one the Files selection highlights, and only while the key position is on it too (`useFilerSelection`), if it is a visible row that may be trashed. If the selection is
 * null, or its row is folded away, nothing happens (a key never reaches what the person cannot see).
 */
export function trashKeyTarget<R extends TrashableRow>(
  rows: readonly R[],
  filerSelected: string | null,
  cursorUri: string | null,
  ctx: { readonly searching: boolean; readonly insideReadOnly: (uri: string) => boolean }
): R | null {
  // The key position must be on the selected row; if the two differ the person cannot tell which one a key would move, so it does nothing.
  if (filerSelected === null || cursorUri !== filerSelected || ctx.searching) return null
  const row = rows.find((candidate) => candidate.more === undefined && candidate.entry.uri === filerSelected)
  if (row === undefined) return null
  return canTrashRow(row, { searching: false, readOnly: ctx.insideReadOnly(row.entry.uri) }) ? row : null
}

export interface TrashSummary {
  /** URIs that moved (including those that went with a folder). */
  readonly moved: readonly string[]
  /** The first refusal, with the URI it belongs to, or null. */
  readonly failure: { readonly uri: string; readonly reason: string | null; readonly params?: TrashOutcome['params'] } | null
}

/** Folds main's per-URI outcomes into what the notice shows. A reply that is not an outcome list counts as a failure of every requested URI. */
export function summarizeTrash(requested: readonly string[], result: TrashEntriesResult | null): TrashSummary {
  const outcomes = result?.outcomes ?? []
  const moved: string[] = []
  let failure: TrashSummary['failure'] = null
  for (const [index, uri] of requested.entries()) {
    const outcome = outcomes[index]
    if (outcome?.ok === true) moved.push(uri)
    else if (failure === null) {
      const reason = outcome?.reason ?? null
      failure = {
        uri,
        reason: reason !== null && isReasonCode(reason) ? reason : 'trash-failed',
        ...(outcome?.params === undefined ? {} : { params: outcome.params })
      }
    }
  }
  return { moved, failure }
}
