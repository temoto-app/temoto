/**
 * The marks of the three search boxes and of their scope toggle. Line icons like the viewer heading's, so the boxes are told apart by
 * shape and not by wording: a page with lines (contents), a tag (file names), a speech balloon (conversations); a folder (this
 * working folder) and a globe (everywhere). Color is `currentColor` only (7.4.1).
 */
import type { SearchTarget } from '../shortcuts.js'

function Svg({ size, children }: { readonly size: number; readonly children: React.ReactNode }): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

export function SearchBoxIcon({ target, size = 14 }: { readonly target: SearchTarget; readonly size?: number }): React.JSX.Element {
  if (target === 'files') {
    return (
      <Svg size={size}>
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <path d="M14 2v6h6" />
        <path d="M16 13H8" />
        <path d="M16 17H8" />
      </Svg>
    )
  }
  if (target === 'names') {
    return (
      <Svg size={size}>
        <path d="M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8z" />
        <path d="M7 7h.01" />
      </Svg>
    )
  }
  return (
    <Svg size={size}>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </Svg>
  )
}

export function ScopeIcon({ scope, size = 13 }: { readonly scope: 'local' | 'global'; readonly size?: number }): React.JSX.Element {
  if (scope === 'local') {
    return (
      <Svg size={size}>
        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
      </Svg>
    )
  }
  return (
    <Svg size={size}>
      <circle cx="12" cy="12" r="10" />
      <path d="M2 12h20" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </Svg>
  )
}
