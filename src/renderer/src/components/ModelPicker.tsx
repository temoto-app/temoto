/**
 * The Composer's Model selection (item 61 / 91, TODO 769). The top-level aliases ("always the latest") stay as a button row, and
 * version-pinned models and unavailable models go in the "Other" menu on the right (the same contents as the CLI's `/model` list in VS Code).
 * The split is a pure function (`splitModelChoices`).
 *
 * TODO 1018: if other backends are available, the menu is shown as groups "backend > model" and lists the models of other
 * backends too (`modelMenuEntries`). A row that crosses backends in a thread with a conversation gets "continue in a new thread" attached,
 * and choosing it branches without confirmation (owner decision 2026-10-26, the no-dialog policy). For a thread that has not been sent to yet,
 * the backend is switched on the spot.
 */
import type { ModelChoice } from '@shared/agent.js'
import type { BackendChoice } from '@shared/thread.js'
import { useT } from '../i18n/index.js'
import {
  groupedModelLabel,
  listedModelChoices,
  modelChoiceLabel,
  modelMenuEntries,
  segmentLabels,
  type ModelMenuEntry
} from '../composer-choice.js'
import { ContextMenu, useContextMenuState } from './ContextMenu.js'
import { Tooltip } from './Tooltip.js'

export function ModelPicker({
  models,
  value,
  onChange,
  backends = [],
  backendId = null,
  crossKind = 'fork',
  onSwitchBackend
}: {
  readonly models: readonly ModelChoice[]
  readonly value: string | null
  readonly onChange: (id: string) => void
  /** All backends (TODO 1018). If omitted or only itself, the same appearance as before. */
  readonly backends?: readonly BackendChoice[]
  /** This thread's backend. */
  readonly backendId?: string | null
  /** The result of a cross-backend choice (the caller decides with `canSwitchBackendInPlace`). */
  readonly crossKind?: 'in-place' | 'fork'
  readonly onSwitchBackend?: (backendId: string, modelId: string | null) => void
}): React.JSX.Element {
  const t = useT()
  const menu = useContextMenuState()
  const entriesFor = (own: readonly ModelChoice[]): ModelMenuEntry[] =>
    backendId === null || onSwitchBackend === undefined
      ? modelMenuEntries({ backends: [], currentBackendId: '', own, value, crossKind })
      : modelMenuEntries({ backends, currentBackendId: backendId, own, value, crossKind })
  // TODO 1204: a version-pinned choice pointing at the same model as the top row (`sameAs`) is listed only when it is selected.
  const listed = listedModelChoices(models, value)
  const ownLabel = entriesFor(listed)[0]?.backendLabel ?? null

  const openMenu = (event: React.MouseEvent<HTMLButtonElement>, entries: readonly ModelMenuEntry[]): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    // Opens from the button's upper left (the Composer is at the window's bottom edge, so `placeContextMenu` flips it upward).
    menu.openMenu(
      {
        preventDefault: () => event.preventDefault(),
        stopPropagation: () => event.stopPropagation(),
        clientX: rect.left,
        clientY: rect.top
      },
      entries.map((entry) => {
        const modelText =
          entry.unavailable && entry.modelLabel !== null
            ? t('composer.modelUnavailable', { label: entry.modelLabel })
            : entry.modelLabel
        return {
          key: entry.key,
          label: groupedModelLabel(entry.backendLabel, modelText),
          ...(entry.unavailable ? { disabled: true } : {}),
          ...(entry.checked ? { checked: true } : {}),
          // TODO 1026: a row of an unusable backend gets a reason attached (a generic sentence if there is no message).
          ...(entry.backendReason !== undefined
            ? { hint: entry.backendReason ?? t('composer.backendUnavailable') }
            : entry.kind === 'fork'
              ? { hint: t('composer.modelNewThread') }
              : {}),
          onSelect: () => {
            if (entry.kind === 'same') {
              if (entry.modelId !== null) onChange(entry.modelId)
            } else onSwitchBackend?.(entry.backendId, entry.modelId)
          }
        }
      })
    )
  }

  // TODO 1434: always a single "current model + down arrow" button (the same shape as the thinking button), and the menu lists everything.
  const current = models.find((m) => m.id === value)
  const label = current === undefined ? (value ?? t('common.model')) : modelChoiceLabel(current, t)
  const full = groupedModelLabel(ownLabel, label)
  const { full: fullText, short: shortText } = segmentLabels(label, current?.shortLabel)
  return (
    <>
      <Tooltip placement="top" content={`${t('common.model')}: ${full}`}>
        <button
          type="button"
          className="composer-model-menu"
          aria-haspopup="menu"
          aria-label={`${t('common.model')}: ${full}`}
          onClick={(event) => openMenu(event, entriesFor(listed))}
        >
          <span className="composer-model-menu-label">
            {shortText === null ? (
              fullText
            ) : (
              <>
                <span className="seg-full">{fullText}</span>
                <span className="seg-short">{shortText}</span>
              </>
            )}
          </span>
          <span aria-hidden="true">▾</span>
        </button>
      </Tooltip>
      <ContextMenu point={menu.point} items={menu.items} onClose={menu.closeMenu} />
    </>
  )
}
