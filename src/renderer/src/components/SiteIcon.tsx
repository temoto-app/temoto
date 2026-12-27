/** A site's favicon from the window's host -> data URL map (`web.favicons()`, TODO 722), or the generic Web mark when there is none. */
import { WebIcon } from '../icons/WebIcon.js'
import { useWeb } from '../webStore.js'

export function SiteIcon({ host }: { readonly host: string | null }): React.JSX.Element {
  const favicon = useWeb((state) => (host === null ? undefined : state.favicons[host]))
  return favicon === undefined ? <WebIcon size={14} /> : <img src={favicon} alt="" width={14} height={14} />
}
