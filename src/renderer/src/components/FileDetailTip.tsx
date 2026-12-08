/**
 * The hover bubble of a Files tree row (TODO 1393, ARCHITECTURE 5.3.1): the full name, then size / dates / kind and, for images,
 * audio and video, what the file's header says (main reads it; the renderer only formats it - `file-detail-format.ts`).
 *
 * Two parts so that search results and the like can use the body later:
 * - `FileDetailBody` fetches and renders for one `uri`. It is mounted by the `Tooltip` only after the 500 ms wait, and the request is
 *   abandoned when the bubble goes away (the result is dropped; main has no cancel and a bounded queue).
 * - `FileRowTip` wraps a tree row in the shared `Tooltip` (`active` = the keyboard cursor rests on it).
 *
 * No error is ever shown: a file that could not be described shows its name (and size / dates when main read them).
 */
import { useEffect, useState, type HTMLAttributes, type ReactElement } from 'react'
import type { FileDescribeResult } from '@shared/file-detail.js'
import { buildDetailView } from '../file-detail-format.js'
import { filesDragActive } from '../files-drag.js'
import { useT } from '../i18n/index.js'
import { useLocale } from '../localeStore.js'
import { Tooltip } from './Tooltip.js'

/** How long the pointer (or the keyboard cursor) must rest on a row before the detail is fetched and shown. */
export const FILE_DETAIL_DELAY_MS = 500
/** A scroll this recent (anywhere) keeps the bubble from opening: the pointer is only passing over rows. */
const SCROLL_QUIET_MS = 300

let lastScrollAt = 0
if (typeof window !== 'undefined') {
  window.addEventListener('scroll', () => (lastScrollAt = Date.now()), true)
}

/** True within `SCROLL_QUIET_MS` after any scroll (a clock that went backwards counts as long ago). */
function scrolledRecently(): boolean {
  const elapsed = Date.now() - lastScrollAt
  return elapsed >= 0 && elapsed < SCROLL_QUIET_MS
}

/** Where the renderer does not even ask main (external volumes). main decides again; this only saves the round trip. */
export function skipsDetailFetch(uri: string, isDirectory: boolean): boolean {
  return isDirectory || uri.startsWith('file:///Volumes/')
}

export function FileDetailBody(props: { readonly uri: string; readonly name: string; readonly fetchDetail: boolean }): ReactElement {
  const { uri, name, fetchDetail } = props
  const t = useT()
  const locale = useLocale((state) => state.resolved)
  const [result, setResult] = useState<FileDescribeResult | null>(null)
  useEffect(() => {
    if (!fetchDetail) return
    let live = true
    // `?.`: a test double of `window.aios.fs` without `describe` must not take the tree down (a bubble is only a nicety).
    void Promise.resolve(window.aios.fs?.describe?.(uri))
      .then((r) => {
        if (live && r !== undefined) setResult(r)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [uri, fetchDetail])
  const view = result !== null && result.status === 'ok' ? buildDetailView(result, t, locale) : null
  return (
    <div className="file-detail">
      <div className="file-detail-name">{name}</div>
      {view === null ? null : (
        <>
          {view.kind === null ? null : <div className="file-detail-kind tooltip-dim">{view.kind}</div>}
          <dl className="file-detail-rows">
            {view.rows.map((row) => (
              <div key={row.label} className="file-detail-row">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </div>
  )
}

export function FileRowTip(props: {
  readonly uri: string
  readonly name: string
  readonly isDirectory: boolean
  /** The keyboard cursor rests on this row and the tree has focus. */
  readonly keyboardActive: boolean
  readonly children: ReactElement<HTMLAttributes<HTMLElement>>
}): ReactElement {
  const { uri, name, isDirectory, keyboardActive, children } = props
  return (
    <Tooltip
      className="file-detail-tip"
      delay={FILE_DETAIL_DELAY_MS}
      placement="right"
      active={keyboardActive}
      hideOnScroll
      when={() => !filesDragActive() && !scrolledRecently()}
      content={() => <FileDetailBody uri={uri} name={name} fetchDetail={!skipsDetailFetch(uri, isDirectory)} />}
    >
      {children}
    </Tooltip>
  )
}
