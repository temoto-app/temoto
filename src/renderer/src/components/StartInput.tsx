/**
 * The start screen's one-line input (TODO 1520, ARCHITECTURE.md 5.2): a URL, words to search, or a file name. The rules are in
 * `start-input.ts`, the lookups in `useStartLookups.ts`. The text belongs to the parent, which hides its lists while there is any.
 *
 * Enter before the file names have answered waits for them (`armed`), because the default row depends on them. It is taken back by any
 * further key and by leaving the field. When the lookup fails the Web search is not the default (`startPlan`), so neither that Enter nor a
 * later one sends the words to the Web without having looked for the file.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { webHostOf } from '@shared/web-view.js'
import { displayPath, fullPath, uriDirname } from '@shared/uri.js'
import { selectActiveCwd } from '../active-cwd.js'
import { keyPlatformOf } from '../composer-keys.js'
import { useT } from '../i18n/index.js'
import { FileIcon } from '../icons/file-icons/FileIcon.js'
import { SearchIcon } from '../icons/SearchIcon.js'
import { useKeybindings } from '../keybindingStore.js'
import { navKey } from '../list-keys.js'
import { notify, openExternalLink, openLinkHref } from '../markdown-link.js'
import { registerStartInput } from '../shortcut-actions.js'
import { newWebTabKeyLabel, searchKeyLabel, UNBOUND_LABEL } from '../shortcuts.js'
import { moveStartCursor, startIntent, startPlan, startRowKey, type StartRow } from '../start-input.js'
import { useStore } from '../store.js'
import { useThreads } from '../threadStore.js'
import { useStartLookups } from '../useStartLookups.js'
import { SiteIcon } from './SiteIcon.js'

const PLATFORM = keyPlatformOf(typeof navigator === 'undefined' ? '' : navigator.platform)

function openRow(row: StartRow): void {
  if (row.kind === 'file') useStore.getState().select(row.file.uri)
  else if (row.kind === 'text') {
    const { uri, query, page } = row.text
    useStore.getState().select(uri, { highlight: query, ...(page === undefined ? {} : { page }) })
  } else if (row.kind === 'path') openLinkHref(row.href, null, {}, undefined, undefined, true)
  else openExternalLink(row.url, {}, true)
}

export function StartInput({ text, onText }: { readonly text: string; readonly onText: (text: string) => void }): React.JSX.Element {
  const t = useT()
  // The key labels are read from the current assignments; this redraws them when the user changes one.
  useKeybindings((state) => state.overrides)
  const cwdUri = useThreads(selectActiveCwd)
  const input = useRef<HTMLInputElement | null>(null)
  const listId = useId()
  /** The row chosen with ↑ / ↓, by its key: rows that arrive later do not move it. */
  const [picked, setPicked] = useState<string | null>(null)
  const [armed, setArmed] = useState(false)

  const intent = startIntent(text)
  const query = intent.kind === 'words' ? intent.query : null
  const { files, texts, answered, failed } = useStartLookups(query, cwdUri)
  const settled = query === null || answered === query
  // `failed` belongs to the words of `answered`: it says nothing about newer ones.
  const { rows, defaultKey } = startPlan(intent, files, texts, settled && failed)
  const find = (key: string | null): StartRow | undefined => rows.find((row) => startRowKey(row) === key)
  const chosen = find(picked)
  const active = chosen ?? (settled ? find(defaultKey) : undefined)
  const activeKey = active === undefined ? null : startRowKey(active)

  useEffect(
    () =>
      registerStartInput(() => {
        input.current?.focus()
        input.current?.select()
      }),
    []
  )

  /** With the text in one update: a waiting Enter must never see the next text. */
  const change = (next: string): void => {
    setPicked(null)
    setArmed(false)
    onText(next)
  }
  // Another conversation shows its own (empty) text without a change here.
  const threadId = useThreads((state) => state.activeThreadId)
  useEffect(() => {
    setPicked(null)
    setArmed(false)
  }, [threadId])

  useEffect(() => {
    if (!armed || !settled) return
    setArmed(false)
    if (active !== undefined) openRow(active)
  }, [armed, settled, active])

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    // Null while an IME is composing: its Enter and arrows are not ours.
    const key = navKey(event)
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (rows.length === 0) return
      event.preventDefault()
      setArmed(false)
      setPicked(moveStartCursor(rows, activeKey, key === 'ArrowDown' ? 1 : -1))
    } else if (key === 'Enter') {
      event.preventDefault()
      if (active !== undefined) openRow(active)
      else if (intent.kind === 'refused') notify(t('viewer.address.unsupported'))
      else if (!settled) setArmed(true)
    } else if (key === 'Escape' && text !== '') {
      event.preventDefault()
      change('')
    }
  }

  const keys = [searchKeyLabel('names', PLATFORM), newWebTabKeyLabel(PLATFORM)].filter((label) => label !== UNBOUND_LABEL)
  return (
    <div className="start-input">
      <input
        ref={input}
        type="text"
        className="search-input"
        value={text}
        placeholder={t('start.input.placeholder')}
        aria-label={t('start.input.label')}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={rows.length > 0}
        aria-controls={rows.length > 0 ? listId : undefined}
        aria-activedescendant={active === undefined ? undefined : `${listId}-${rows.indexOf(active)}`}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => change(event.target.value)}
        onBlur={() => setArmed(false)}
        onKeyDown={onKeyDown}
      />
      {text === '' && keys.length > 0 ? <kbd>{keys.join(' / ')}</kbd> : null}
      {rows.length === 0 ? null : (
        <ul id={listId} className="start-candidates" role="listbox" aria-label={t('viewer.address.suggestions')}>
          {rows.map((row, index) => (
            <li
              key={startRowKey(row)}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={row === active}
              className={`start-row start-candidate-${row.kind}${row === active ? ' active' : ''}`}
              // Keep the focus in the field.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => openRow(row)}
            >
              <Candidate row={row} cwdUri={cwdUri} />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Candidate({ row, cwdUri }: { readonly row: StartRow; readonly cwdUri: string | null }): React.JSX.Element {
  const t = useT()
  const homeUri = useStore((state) => state.appInfo?.homeUri ?? '')
  if (row.kind === 'file') {
    const { uri, name, inCwd } = row.file
    const folder = uriDirname(uri)
    const path = folder === null ? '' : displayPath(folder, homeUri)
    // Inside the working folder: relative to it, as in the lists below the field.
    const base = inCwd && cwdUri !== null ? fullPath(cwdUri) : null
    const inside = base !== null && folder !== null && `${fullPath(folder)}/`.startsWith(`${base}/`)
    return (
      <>
        <span className="start-row-icon">
          <FileIcon name={name} isDirectory={false} />
        </span>
        <span className="start-row-name" title={fullPath(uri)}>
          {name}
        </span>
        <span className="start-row-detail">{inside ? fullPath(folder).slice(base.length + 1) : path}</span>
      </>
    )
  }
  if (row.kind === 'text') {
    return (
      <>
        <span className="start-row-icon">
          <FileIcon name={row.text.name} isDirectory={false} />
        </span>
        <span className="start-row-name" title={fullPath(row.text.uri)}>
          {row.text.name}
        </span>
        <span className="start-row-detail">{row.text.snippet}</span>
        <span className="start-row-mark">{t('start.inContents')}</span>
      </>
    )
  }
  if (row.kind === 'path') {
    return (
      <>
        <span className="start-row-icon">
          <FileIcon name={row.href.slice(row.href.lastIndexOf('/') + 1)} isDirectory={false} />
        </span>
        <span className="start-row-name">{t('start.open', { target: row.href })}</span>
      </>
    )
  }
  return (
    <>
      <span className="start-row-icon">{row.kind === 'url' ? <SiteIcon host={webHostOf(row.url)} /> : <SearchIcon size={14} />}</span>
      <span className="start-row-name">{row.kind === 'url' ? t('start.open', { target: row.url }) : t('start.searchWeb', { query: row.query })}</span>
    </>
  )
}
