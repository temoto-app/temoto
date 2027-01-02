/**
 * The address bar in the file viewer's heading (TODO 970). It used to be a read-only path display (`<span className="viewer-path">`);
 * it is now a field that can always be typed into.
 *
 * - Normally shows the path of the displayed file (`~/…`). Click selects it all; type and press Enter to open. Esc discards what was typed and restores.
 * - Dispatch is by `viewerAddressTarget` (`@shared/viewer-address.ts`). A URL **adds a Web tab** and opens there (same as a plain click on a link in
 *   an answer, `openExternalLink`. The file stays in the history, back returns to it, and the draft stays in the table); a path goes through the same
 *   `openLinkHref` as links in the body (relative paths are based on the folder of the displayed file). **Main re-validates both** (a URL by `isWebViewerUrl`, a path by
 *   the choke point of `fs.resolveLink` = `FsAccess.assertAllowed` and existence). If it cannot be opened, the reason goes to the band at the top of the window (the existing band for paths;
 *   schemes other than http(s) are refused here).
 * - Right-click is the path menu as before (TODO 299). The symlink target (TODO 558) is attached next to it by the caller.
 * - TODO 1298: while typing, a drop-down offers file names inside the conversation's working folder (the ⌘P search scoped
 *   to the cwd) and one "Search Google for …" row. Rules in `viewer-address-suggest.ts`. ↑ / ↓ pick, Enter opens the
 *   picked row (nothing picked = what was typed, as before; TODO 1362: exactly one file row is picked automatically, never opened by itself), Esc first closes the drop-down and keeps the input.
 */
import { flushSync } from 'react-dom'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { viewerAddressTarget } from '@shared/viewer-address.js'
import { displayPath } from '@shared/uri.js'
import { isGitRepositoryUri } from '@shared/plugin-git.js'
import type { FileSearchResult } from '@shared/types.js'
import { notify, openExternalLink, openLinkHref } from '../markdown-link.js'
import { useT } from '../i18n/index.js'
import { useThreads } from '../threadStore.js'
import { selectActiveCwd } from '../active-cwd.js'
import { useSearch } from '../searchStore.js'
import {
  addressFileRows,
  addressSuggestQuery,
  addressSuggestions,
  effectiveAddressCursor,
  moveAddressCursor,
  type AddressSuggestion
} from '../viewer-address-suggest.js'
import { elideAddressHead } from '../viewer-address-elide.js'
import { pointerReallyMoved } from '../pointer-moved.js'

/** Delay from the last keystroke to the lookup (same as the `@` completion). */
const SUGGEST_DEBOUNCE_MS = 120
/** Asked from the index: more than shown, since folders are dropped. */
const SUGGEST_FETCH_LIMIT = 24

/**
 * File rows for `query` inside `cwdUri` (TODO 1298). Empty when either is missing. Overtaken and cancelled answers are
 * dropped; while a lookup is in flight the previous rows stay (no flicker).
 */
function useAddressFileRows(
  query: string | null,
  cwdUri: string | null
): { readonly rows: readonly AddressSuggestion[]; readonly answered: string | null } {
  // `answered` is the words the rows belong to (TODO 1362): while a newer lookup is in flight the old rows stay on screen, but
  // they must not drive the automatic pick.
  const [state, setState] = useState<{ rows: readonly AddressSuggestion[]; answered: string | null }>({ rows: [], answered: null })
  const request = useRef(0)
  useEffect(() => {
    request.current += 1
    const mine = request.current
    const search = typeof window === 'undefined' ? undefined : window.aios?.fs?.searchFiles
    if (query === null || cwdUri === null || search === undefined) {
      setState({ rows: [], answered: null })
      return
    }
    const timer = setTimeout(() => {
      // The cwd is the scope: only that subtree is searched (main and the index process validate it; 0 hits if it does not pass).
      void search(query, SUGGEST_FETCH_LIMIT, null, cwdUri)
        .then((result: FileSearchResult) => {
          useSearch.getState().noteIndexAnswered()
          if (mine !== request.current) return
          setState({ rows: result.cancelled ? [] : addressFileRows(result.entries, cwdUri), answered: query })
        })
        .catch((err: unknown) => {
          if (mine === request.current) setState({ rows: [], answered: query })
          useSearch.getState().noteIndexError(err)
        })
    }, SUGGEST_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query, cwdUri])
  return query === null || cwdUri === null ? { rows: [], answered: null } : state
}

/**
 * TODO 1402: the path as drawn while the field is not being edited. When it does not fit the field's inner width, the start is
 * replaced by `…` so the file name at the end stays visible. Measured with a canvas in the field's own font (full-width
 * characters included). `width` is null until the field has been measured (the full text is shown then).
 */
function useElidedPath(input: React.RefObject<HTMLInputElement | null>, text: string, active: boolean): string {
  // The field's inner width and font; they change only on a resize / theme change, not on every render of the parent.
  const [box, setBox] = useState<{ readonly width: number; readonly font: string } | null>(null)
  useLayoutEffect(() => {
    const el = input.current
    if (el === null) return
    const read = (): void => {
      const style = getComputedStyle(el)
      const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      setBox((old) => (old !== null && old.width === width && old.font === style.font ? old : { width, font: style.font }))
    }
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(el)
    return () => observer.disconnect()
  }, [input])
  // Measured again only when the path, the width or the font changes (the canvas context is shared).
  return useMemo(() => {
    if (!active || box === null || box.width <= 0) return text
    const context = measureContext()
    if (context === null) return text
    context.font = box.font
    return elideAddressHead(text, (candidate) => context.measureText(candidate).width <= box.width)
  }, [active, box, text])
}

let sharedContext: CanvasRenderingContext2D | null | undefined
/** One canvas for the whole app (null when the environment has none). */
function measureContext(): CanvasRenderingContext2D | null {
  if (sharedContext === undefined) sharedContext = document.createElement('canvas').getContext('2d')
  return sharedContext
}

export function ViewerAddressBar({
  uri,
  homeUri,
  onContextMenu,
  leading
}: {
  readonly uri: string
  readonly homeUri: string
  readonly onContextMenu: (event: React.MouseEvent<HTMLInputElement>) => void
  /** Drawn inside the field, at its left end (the heading's "copy path", TODO 1579). */
  readonly leading?: React.ReactNode
}): React.JSX.Element {
  const t = useT()
  const input = useRef<HTMLInputElement | null>(null)
  /** What is being typed (null = not typing; show the displayed path). */
  const [address, setAddress] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)
  const shown = displayPath(uri, homeUri)
  // The base of a relative path typed here. The Source Control view shows no file (TODO 1508), so the conversation's folder is used.
  const linkBase = isGitRepositoryUri(uri) ? null : uri
  // TODO 1402: while the field has focus the full text is shown (it is selected and editable); otherwise it may be shortened for display.
  const [focused, setFocused] = useState(false)
  const drawn = useElidedPath(input, shown, !focused && address === null)
  // TODO 1298: the completion drop-down. `menuClosed` is Esc's first press (the input stays); typing opens it again.
  const cwdUri = useThreads(selectActiveCwd)
  const [menuClosed, setMenuClosed] = useState(false)
  // TODO 1362: `cursor` is only what the user chose (↑ / ↓ / hover); `moved` says they did. Until then the highlighted row is derived
  // (the only file row, if exactly one and its rows answer the current words).
  const [userCursor, setUserCursor] = useState({ cursor: -1, moved: false })
  const query = menuClosed ? null : addressSuggestQuery(address)
  const { rows: fileRows, answered } = useAddressFileRows(query, cwdUri)
  const suggestions = query === null ? [] : addressSuggestions(query, fileRows)
  const cursor = effectiveAddressCursor(userCursor, suggestions, query !== null && answered === query, {
    typed: query ?? '',
    baseUri: uri
  })
  const picked = cursor >= 0 ? suggestions[cursor] : undefined
  const listId = useId()

  // When we move to another file, discard what was being typed. Keep it while typing (the field has focus) (same as the Web URL field, TODO 554).
  useEffect(() => {
    if (input.current !== null && document.activeElement === input.current) return
    setAddress(null)
    setInvalid(false)
  }, [uri])

  const reset = useCallback(() => {
    setAddress(null)
    setInvalid(false)
    setMenuClosed(false)
    setUserCursor({ cursor: -1, moved: false })
  }, [])

  /** A drop-down row was chosen (TODO 1298). A file opens like a path typed in (the band shows why if it cannot); Google opens a Web tab. */
  const choose = useCallback(
    (suggestion: AddressSuggestion) => {
      reset()
      input.current?.blur()
      if (suggestion.kind === 'google') openExternalLink(suggestion.url, {}, true)
      else if (suggestion.uri !== uri) openLinkHref(suggestion.uri, linkBase, {}, undefined, undefined, true)
    },
    [linkBase, reset, uri]
  )

  const submit = useCallback(() => {
    if (address === null) return
    const target = viewerAddressTarget(address)
    if (target.kind === 'none') {
      reset()
      return
    }
    if (target.kind === 'unsupported') {
      setInvalid(true)
      notify(t('viewer.address.unsupported'))
      return
    }
    reset()
    input.current?.blur()
    if (target.kind === 'web') openExternalLink(target.url, {}, true)
    else if (target.kind === 'hostOrPath') {
      // Try it as a path first (line and anchor are also the same as links in the body); if it does not exist, open it on the Web as a host name.
      openLinkHref(target.href, linkBase, {}, () => openExternalLink(target.url, {}, true), undefined, true)
    } else if (target.href !== shown) openLinkHref(target.href, linkBase, {}, undefined, undefined, true)
  }, [address, linkBase, reset, shown, t])

  const menuOpen = suggestions.length > 0

  return (
    <span className="viewer-address-wrap">
      {/* The field and what is drawn inside it. Not positioned against: the drop-down spans the heading (TODO 1511). */}
      <span className="viewer-address-field">
        {leading}
        <input
          ref={input}
          type="text"
          className={`viewer-path viewer-address${invalid ? ' invalid' : ''}`}
          value={address ?? (focused ? shown : drawn)}
          title={shown}
          placeholder={t('viewer.address.placeholder')}
          aria-label={t('viewer.address.label')}
          aria-invalid={invalid}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? listId : undefined}
          aria-activedescendant={picked === undefined ? undefined : `${listId}-${cursor}`}
          spellCheck={false}
          autoComplete="off"
          onFocus={(event) => {
            // The full text replaces the shortened one before it is selected (flushSync: the value must be the long one when `select()` runs).
            const el = event.currentTarget
            flushSync(() => setFocused(true))
            el.select()
          }}
          onChange={(event) => {
            setAddress(event.target.value)
            setInvalid(false)
            setMenuClosed(false)
            setUserCursor({ cursor: -1, moved: false })
          }}
          onBlur={() => {
            setFocused(false)
            reset()
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && menuOpen) {
              event.preventDefault()
              setUserCursor({ cursor: moveAddressCursor(cursor, suggestions.length, event.key === 'ArrowDown' ? 1 : -1), moved: true })
            } else if (event.key === 'Enter') {
              event.preventDefault()
              if (picked !== undefined) choose(picked)
              else submit()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              // The first Esc closes the drop-down and keeps what was typed; the next one discards it (as before).
              if (menuOpen) {
                setMenuClosed(true)
                setUserCursor({ cursor: -1, moved: false })
                return
              }
              reset()
              event.currentTarget.blur()
            }
          }}
          onContextMenu={onContextMenu}
        />
      </span>
      {menuOpen ? (
        <ul id={listId} className="viewer-address-menu" role="listbox" aria-label={t('viewer.address.suggestions')}>
          {suggestions.map((suggestion, index) => (
            <li
              key={suggestion.kind === 'file' ? suggestion.uri : 'google'}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === cursor}
              className={`${suggestion.kind === 'google' ? 'address-google' : 'address-file'}${index === cursor ? ' active' : ''}`}
              // Keep the focus in the field (its blur would discard the input before the click lands).
              onMouseDown={(event) => {
                event.preventDefault()
                choose(suggestion)
              }}
              // TODO 1539: only a real move picks a row. The list appearing under a resting pointer must not decide what Enter opens.
              onMouseMove={(event) => {
                if (pointerReallyMoved(event.nativeEvent)) setUserCursor({ cursor: index, moved: true })
              }}
            >
              {suggestion.kind === 'file' ? (
                <>
                  <span className="address-name">{suggestion.name}</span>
                  {suggestion.path === '' ? null : <span className="address-path">{suggestion.path}</span>}
                </>
              ) : (
                t('viewer.address.google', { query: suggestion.query })
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </span>
  )
}
