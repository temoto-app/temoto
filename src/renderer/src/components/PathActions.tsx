/**
 * Two buttons, "copy full path" and "reveal in Finder" (TODO 289).
 * `PathActions` is the pair used on rows (search results, file tree, on hover); the viewer heading places the two buttons apart
 * (TODO 1579: copy inside the address bar, reveal next to "Show in Files").
 *
 * - Copy writes the real path (not folded to `~`) with `navigator.clipboard.writeText` (T17, the same approach as
 *   code copy in `ThreadPane`). After a press it shows a check mark for 1.5 seconds.
 * - Reveal in Finder goes through main's IPC (`editor.reveal`); main re-validates the URI with `assertAllowed`.
 * - A press does not bubble up to the row click (`stopPropagation`).
 */
import { useEffect, useState } from 'react'
import type { Platform } from '@shared/types.js'
import { fullPath } from '@shared/uri.js'
import { useStore } from '../store.js'
import { useT } from '../i18n/index.js'
import { revealInFinder } from '../reveal-in-finder.js'
import { CheckIcon } from '../icons/CheckIcon.js'
import { CopyPathIcon } from '../icons/CopyPathIcon.js'
import { RevealIcon } from '../icons/RevealIcon.js'
import { Tooltip } from './Tooltip.js'

/** Key for the "reveal in Finder" label. Finder is a macOS-only name, so the label differs per OS. */
export function revealLabelKey(
  platform: Platform | undefined
): 'path.revealMac' | 'path.revealWin' | 'path.revealOther' {
  return platform === 'darwin'
    ? 'path.revealMac'
    : platform === 'win32'
      ? 'path.revealWin'
      : 'path.revealOther'
}

/** Writes the real path to the clipboard. The right-click menu (TODO 299) uses the same route. */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

interface PathButtonProps {
  readonly uri: string
  readonly className?: string
}

const buttonClass = (className: string | undefined): string => (className === undefined ? 'icon-button' : `icon-button ${className}`)

/** "Copy full path". The viewer heading puts it inside the address bar, at its left end (TODO 1579). */
export function CopyPathButton({ uri, className }: PathButtonProps): React.JSX.Element {
  const t = useT()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <Tooltip content={copied ? t('common.copied') : t('path.copy')}>
      <button
        type="button"
        className={buttonClass(className)}
        onClick={(event) => {
          event.stopPropagation()
          void writeClipboard(fullPath(uri)).then((ok) => {
            if (ok) setCopied(true)
          })
        }}
        aria-label={t('path.copy')}
      >
        {copied ? <CheckIcon /> : <CopyPathIcon />}
      </button>
    </Tooltip>
  )
}

/** "Reveal in Finder". In the viewer heading it sits right of "Show in Files" (TODO 1579). */
export function RevealButton({
  uri,
  asDirectory = false,
  className,
  foldRank
}: PathButtonProps & {
  readonly asDirectory?: boolean
  /** TODO 1514-1: in the viewer heading, the rank at which it folds into the "…" menu. */
  readonly foldRank?: number
}): React.JSX.Element {
  const t = useT()
  const platform = useStore((state) => state.appInfo?.platform)
  const revealLabel = t(revealLabelKey(platform))
  return (
    <Tooltip content={revealLabel}>
      <button
        type="button"
        className={buttonClass(className)}
        onClick={(event) => {
          event.stopPropagation()
          void revealInFinder(uri, asDirectory)
        }}
        aria-label={revealLabel}
        data-fold={foldRank}
        data-fold-key={foldRank === undefined ? undefined : 'reveal'}
      >
        <RevealIcon />
      </button>
    </Tooltip>
  )
}

/** The pair, for a search result row or a file tree row. */
export function PathActions({
  uri,
  asDirectory = false,
  className
}: PathButtonProps & { readonly asDirectory?: boolean }): React.JSX.Element {
  return (
    <>
      <CopyPathButton uri={uri} className={className} />
      <RevealButton uri={uri} asDirectory={asDirectory} className={className} />
    </>
  )
}
