/**
 * The title bar's maximize-viewer toggle (TODO 1359). A window outline with the four corners of an "expand" mark inside it; **the
 * inside is filled while the viewer fills the window** (the same "filled = on" signal as the sidebar / viewer toggles), so the pressed
 * button reads as "restore". Inline SVG, color only via `currentColor` (7.4.1).
 */
export function LayoutMaximizeIcon({ maximized }: { readonly maximized: boolean }): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      {maximized ? (
        <rect x="6" y="7.5" width="12" height="9" rx="0.5" fill="currentColor" stroke="none" />
      ) : (
        <path d="M7 10.5v-3h3M17 10.5v-3h-3M7 13.5v3h3M17 13.5v3h-3" />
      )}
    </svg>
  )
}
