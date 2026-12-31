/**
 * What the viewer shows with nothing open (TODO 1485 / 1520, ARCHITECTURE.md 5.2): one input for a URL, words or a file name
 * (`StartInput.tsx`), what was opened recently in the conversation's working folder, and its changed files. While something is typed the
 * candidates take the place of the lists. Drawn by the host itself, no extension takes part. A section with nothing in it is not drawn.
 *
 * It holds no state of its own beyond the screen: the changed files come with the BottomBar's git summary (`useGitStatus`), which
 * carries them only while this screen asks for them. For the AI the viewer still has nothing open (`listOpenFiles` / `getViewerScreenshot`).
 */
import { useEffect, useState } from 'react'
import type { GitChangedFile, GitFileChange } from '@shared/git.js'
import { uriBasename } from '@shared/uri.js'
import type { ViewerRecent } from '@shared/viewer-recents.js'
import { webHostOf } from '@shared/web-view.js'
import { useGitStatus } from '../gitStatusStore.js'
import { useT } from '../i18n/index.js'
import { FileIcon } from '../icons/file-icons/FileIcon.js'
import { showInFiles } from '../show-in-files.js'
import { useStore } from '../store.js'
import { useThreads } from '../threadStore.js'
import { initWeb, openSavedWebUrl } from '../webStore.js'
import { useViewerNavState } from '../viewerHistory.js'
import { useClearViewerHistoryMenu } from './clearViewerHistoryMenu.js'
import { ContextMenu } from './ContextMenu.js'
import { SiteIcon } from './SiteIcon.js'
import { StartInput } from './StartInput.js'

/** The letters VS Code's Source Control uses. */
const CHANGE_MARK: Readonly<Record<GitFileChange, string>> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: 'U',
  conflict: '!'
}

/**
 * Opens a changed file: the diff against `HEAD`, or, as VS Code does, the file itself when `HEAD` has nothing to compare it with. A
 * file whose diff cannot be made (an image, a large file) opens as a file too. Returns false if nothing could be shown.
 */
export async function openChangedFile(file: GitChangedFile): Promise<boolean> {
  if (file.isDirectory) {
    showInFiles(file.uri, true)
    return true
  }
  const { select } = useStore.getState()
  if (file.change === 'untracked' || file.change === 'added') {
    select(file.uri)
    return true
  }
  const threadId = useThreads.getState().activeThreadId
  const result = await window.aios.git
    .diff({ uri: file.uri, ...(file.oldUri === undefined ? {} : { oldUri: file.oldUri }) })
    .catch(() => null)
  // The person has moved on while main was reading: do not cover what they opened.
  const now = useStore.getState()
  if (useThreads.getState().activeThreadId !== threadId || now.selectedUri !== null || now.transient !== null) return true
  if (result?.ok === true) {
    now.openDiff(result.diff)
    return true
  }
  if (file.change === 'deleted') return false
  select(file.uri)
  return true
}

function ChangedFiles(): React.JSX.Element | null {
  const t = useT()
  const status = useGitStatus((state) => state.status)
  /** The file whose changes could not be shown, until the next press or the next reading of git. */
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => setFailed(null), [status])
  useEffect(() => useGitStatus.getState().showFiles(), [])
  if (status === null || status.files.length === 0) return null
  return (
    <section className="start-section start-changed" aria-labelledby="start-changed-heading">
      <h2 id="start-changed-heading">{t('start.changed')}</h2>
      <ul>
        {status.files.map((file) => {
          const slash = file.path.lastIndexOf('/')
          const label = t(`start.change.${file.change}`)
          return (
            <li key={file.uri}>
              <button
                type="button"
                className={`start-row ${file.change}`}
                title={`${file.path} — ${label}`}
                onClick={() => {
                  setFailed(null)
                  void openChangedFile(file).then((shown) => (shown ? undefined : setFailed(uriBasename(file.uri))))
                }}
              >
                <span className="start-row-icon">
                  <FileIcon name={uriBasename(file.uri)} isDirectory={file.isDirectory} />
                </span>
                <span className="start-row-name">
                  {file.path.slice(slash + 1)}
                  {file.isDirectory ? '/' : ''}
                </span>
                <span className="start-row-detail">{slash < 0 ? '' : file.path.slice(0, slash)}</span>
                <span className={`start-row-mark ${file.change}`} aria-label={label}>
                  {CHANGE_MARK[file.change]}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {status.moreFiles > 0 ? <div className="start-row note">{t('start.more', { count: status.moreFiles })}</div> : null}
      {failed === null ? null : (
        <div className="start-row note" role="alert">
          {t('start.diffFailed', { name: failed })}
        </div>
      )}
    </section>
  )
}

/** Read when the screen appears, when the conversation changes, and on focus (another window may have opened something). */
function RecentlyOpened(): React.JSX.Element | null {
  const t = useT()
  const menu = useClearViewerHistoryMenu()
  const nav = useViewerNavState()
  const threadId = useThreads((state) => state.activeThreadId)
  const [recent, setRecent] = useState<{ readonly threadId: string; readonly items: readonly ViewerRecent[] } | null>(null)
  useEffect(() => {
    if (threadId === null) return
    let latest = 0
    const read = (): void => {
      const mine = ++latest
      window.aios.threads.viewerRecents(threadId).then(
        // `undefined` comes from a main that is shutting down.
        (items: readonly ViewerRecent[] | undefined) => (mine === latest ? setRecent({ threadId, items: items ?? [] }) : undefined),
        () => undefined
      )
    }
    read()
    window.addEventListener('focus', read)
    const offCleared = window.aios.threads.onViewerHistoryCleared(read)
    return () => {
      latest = -1
      window.removeEventListener('focus', read)
      offCleared()
    }
  }, [threadId])
  // The list of the conversation before this one is never shown while the new one is read.
  if (recent === null || recent.threadId !== threadId || recent.items.length === 0) return null
  return (
    // TODO 1511 (7): the way to clear when nothing is open (the heading with the back / forward buttons is gone then).
    <section
      className="start-section start-recent"
      aria-labelledby="start-recent-heading"
      onContextMenu={(event) => menu.open(event, nav.clearable)}
    >
      <h2 id="start-recent-heading">{t('start.recent')}</h2>
      <ul>
        {recent.items.map(({ uri, name, detail }) => {
          const isFile = uri.startsWith('file:')
          return (
            <li key={uri}>
              <button
                type="button"
                className="start-row"
                title={isFile && detail !== '' ? `${detail}/${name}` : isFile ? name : uri}
                onClick={() => (isFile ? useStore.getState().select(uri) : openSavedWebUrl(uri, false, true))}
              >
                <span className="start-row-icon">{isFile ? <FileIcon name={name} isDirectory={false} /> : <SiteIcon host={webHostOf(uri)} />}</span>
                <span className="start-row-name">{name}</span>
                <span className="start-row-detail">{detail}</span>
              </button>
            </li>
          )
        })}
      </ul>
      <ContextMenu point={menu.point} items={menu.items} onClose={menu.closeMenu} />
    </section>
  )
}

export function StartScreen({
  frame
}: {
  /** Places the input field (the viewer's heading) and the rest (the body). */
  readonly frame: (field: React.JSX.Element, body: React.JSX.Element) => React.JSX.Element
}): React.JSX.Element {
  const threadId = useThreads((state) => state.activeThreadId)
  /** What is typed, for the conversation it was typed in: another conversation starts empty. */
  const [typed, setTyped] = useState<{ readonly threadId: string | null; readonly text: string }>({ threadId: null, text: '' })
  const text = typed.threadId === threadId ? typed.text : ''
  // The favicons (once per window; the Sidebar usually has done it already).
  useEffect(() => initWeb(), [])
  return (
    <StartInput text={text} onText={(next) => setTyped({ threadId, text: next })}>
      {(field, candidates) =>
        frame(
          field,
          <div className="start-screen">
            {candidates}
            {/* Hidden, not removed: clearing the field shows them at once, without asking main and git again. */}
            <div className="start-lists" hidden={text.trim() !== ''}>
              <RecentlyOpened />
              <ChangedFiles />
            </div>
          </div>
        )
      }
    </StartInput>
  )
}
