/**
 * "New tab" at the right end of the viewer heading (TODO 1578; it used to be in the thread heading). The same start page as Cmd+T
 * (`openStartPage`, TODO 1525) with the "+" of the Sidebar's Tabs. Every viewer heading draws it, and it never folds into "…".
 */
import { useT } from '../i18n/index.js'
import { openStartPage } from '../shortcut-actions.js'
import { NewTabIcon } from '../icons/NewTabIcon.js'
import { Tooltip } from './Tooltip.js'

export function ViewerNewTabButton(): React.JSX.Element {
  const t = useT()
  return (
    <Tooltip content={t('viewer.newTab')}>
      <button type="button" className="icon-button viewer-new-tab" aria-label={t('viewer.newTab')} onClick={() => openStartPage()}>
        <NewTabIcon />
      </button>
    </Tooltip>
  )
}
