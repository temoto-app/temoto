/**
 * The Composer's thinking-depth selector (TODO 1434). A single "current level + down arrow" button that opens a menu,
 * the same shape as the model button (`ModelPicker`), so that the lower row stays on one line.
 * The menu is the shared `ContextMenu` (arrows move, Enter chooses, Esc closes, focus returns to the button).
 */
import { useT } from '../i18n/index.js'
import { ContextMenu, useContextMenuState } from './ContextMenu.js'
import { Tooltip } from './Tooltip.js'

export interface ThinkingPickerOption<T extends string> {
  readonly value: T
  readonly label: string
  /** The description kept from the old segment (`thinking: Deep`); shown as the row's hint in the menu. */
  readonly title?: string
}

export function ThinkingPicker<T extends string>({
  options,
  value,
  onChange
}: {
  readonly options: readonly ThinkingPickerOption<T>[]
  readonly value: T | null
  readonly onChange: (value: T) => void
}): React.JSX.Element {
  const t = useT()
  const menu = useContextMenuState()
  const current = options.find((o) => o.value === value)
  const text = current?.label ?? t('common.thinking')
  const name = `${t('common.thinking')}: ${text}`
  return (
    <>
      <Tooltip placement="top" content={name}>
        <button
          type="button"
          className="composer-model-menu composer-thinking-menu"
          aria-haspopup="menu"
          aria-label={name}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            menu.openMenu(
              {
                preventDefault: () => event.preventDefault(),
                stopPropagation: () => event.stopPropagation(),
                clientX: rect.left,
                clientY: rect.top
              },
              options.map((o) => ({
                key: o.value,
                label: o.label,
                ...(o.title === undefined ? {} : { hint: o.title }),
                checked: o.value === value,
                onSelect: () => {
                  if (o.value !== value) onChange(o.value)
                }
              }))
            )
          }}
        >
          <span className="composer-model-menu-label">{text}</span>
          <span aria-hidden="true">▾</span>
        </button>
      </Tooltip>
      <ContextMenu point={menu.point} items={menu.items} onClose={menu.closeMenu} />
    </>
  )
}
