/**
 * The page info button left of the Web view's address (TODO 1370): two sliders, as Chrome's "site settings". Color is
 * `currentColor` only (7.4.1).
 */
export function WebSiteInfoIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M2.5 5h4.5M10.5 5h3" />
      <circle cx="8.75" cy="5" r="1.75" />
      <path d="M2.5 11h2M8 11h5.5" />
      <circle cx="6.25" cy="11" r="1.75" />
    </svg>
  )
}

/** TODO 1370: the mark that this page was allowed the microphone (in the page info button). `currentColor` only. */
export function WebMicIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0" />
      <path d="M12 18v3" />
    </svg>
  )
}

/** TODO 1370: the mark that this page was allowed the camera (in the page info button). `currentColor` only. */
export function WebCameraIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="6.5" width="13" height="11" rx="2" />
      <path d="M15.5 10.5 21.5 7v10l-6-3.5" />
    </svg>
  )
}
