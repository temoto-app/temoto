/**
 * The icon button at the top right of the thread heading, left of the magnifier (TODO 865, wave 43): export of the whole
 * conversation (TODO 818). Pressing it shows a small menu "Save as PDF..." / "Save as HTML..." (TODO 866, `ExportMenu`).
 *
 * "New tab" and "Open the working folder in the external editor" were here too; TODO 1578 moved the former to the right end of
 * the viewer heading (`ViewerNewTabButton`) and the latter to the first row of the ⋯ menu (`ThreadSettingsMenu`).
 *
 * It is a separate file from ThreadPane.tsx (same reason as RewindMenu: parallel bundles touch the same file). The export is
 * inside `.menu-anchor`, which is a direct child of `.thread-header` and is `flex: 0 0 auto`.
 */
import { useThreads } from '../threadStore.js'
import { ExportMenu } from './ExportMenu.js'

export function ThreadHeaderActions({ threadId }: { threadId: string }): React.JSX.Element | null {
  const thread = useThreads((state) => state.threadsById[threadId]?.thread)
  if (thread === undefined) return null

  return (
    <ExportMenu
      threadId={thread.id}
      target={{ kind: 'all' }}
      className="thread-action-export"
      buttonClassName="thread-action"
    />
  )
}
