/**
 * TODO 1576: the band of icon buttons under the Files filter field. It repeats the shortcut roots at the top of the tree
 * (TODO 520: Downloads … tmp) so that they stay reachable after the tree has been scrolled down. The rows in the tree stay.
 */
import type { FileEntry } from '@shared/types.js'
import { useT } from '../i18n/index.js'
import { shortcutLabelKey } from '../file-tree.js'
import { specialFolderFor } from '../file-icons.js'
import { FileIcon } from '../icons/file-icons/FileIcon.js'
import { Tooltip } from './Tooltip.js'

export function ShortcutBar({
  roots,
  homeUri,
  onOpen
}: {
  readonly roots: readonly FileEntry[]
  readonly homeUri: string
  /** `rootIndex` is the position in `roots` (the row key of that root is built from it). */
  readonly onOpen: (entry: FileEntry, rootIndex: number) => void
}): React.JSX.Element | null {
  const t = useT()
  if (!roots.some((root) => root.shortcut !== undefined)) return null
  return (
    <div className="files-shortcut-bar" role="group" aria-label={t('files.shortcut.bar')}>
      {roots.map((root, index) => {
        const key = shortcutLabelKey(root)
        if (key === null) return null
        const label = t(key)
        return (
          <Tooltip key={root.uri} content={label}>
            <button
              type="button"
              className="icon-button files-shortcut"
              aria-label={label}
              data-shortcut={root.shortcut}
              onClick={() => onOpen(root, index)}
            >
              <FileIcon name={root.name} isDirectory special={specialFolderFor(root.uri, homeUri)} />
            </button>
          </Tooltip>
        )
      })}
    </div>
  )
}
