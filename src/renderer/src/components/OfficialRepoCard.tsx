/**
 * TODO 1422: a fixed card for the official public repository, shown in Settings > Update.
 *
 * The title, the description and the icon are bundled with the app: nothing is fetched (no OGP request, so it works offline and has no
 * network or image-safety surface). The URL is built from `product.json` (`releaseRepo`), never written by hand. Pressing it opens the page
 * in the built-in Web view (the same path as a link in an answer, `openExternalLink`) and closes the settings editor.
 */
import { PUBLIC_RELEASE_REPO } from '@shared/product.js'
import { useT } from '../i18n/index.js'
import { openExternalLink } from '../markdown-link.js'
import { useSettingsEditor } from '../settingsEditorStore.js'

/** The page the card opens (TODO 1483: the list of releases; the repository's top page is one tab away from there). */
export const OFFICIAL_REPO_URL = `https://github.com/${PUBLIC_RELEASE_REPO}/releases`

export function OfficialRepoCard(): React.JSX.Element {
  const t = useT()
  const close = useSettingsEditor((state) => state.close)
  return (
    <button
      type="button"
      className="official-repo-card"
      title={OFFICIAL_REPO_URL}
      onClick={() => {
        // A human click: `user` is true, as for a link click in an answer.
        openExternalLink(OFFICIAL_REPO_URL, {}, true)
        close()
      }}
    >
      <svg className="official-repo-card-icon" viewBox="0 0 24 24" width="32" height="32" aria-hidden="true" focusable="false">
        <path
          d="M12 2.5 3.5 7v10L12 21.5 20.5 17V7L12 2.5Zm0 0v9m0 0L3.5 7M12 11.5 20.5 7"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </svg>
      <span className="official-repo-card-text">
        <span className="official-repo-card-title">{t('update.officialRepo.title', { repo: PUBLIC_RELEASE_REPO })}</span>
        <span className="official-repo-card-desc">{t('update.officialRepo.desc')}</span>
        <span className="official-repo-card-url">{OFFICIAL_REPO_URL.replace(/^https:\/\//, '')}</span>
      </span>
    </button>
  )
}
