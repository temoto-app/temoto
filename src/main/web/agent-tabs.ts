/**
 * TODO 1388 stage 1 (ARCHITECTURE 7.6.10 3.): which tabs the AI may operate. Pure (no electron): only the AI's own tabs of the
 * conversation's row (`opener === 'agent'`, main's own mark from the `openUrl` ticket, TODO 1329), and only Web pages - never a person's
 * tab, another conversation's tab, a blank tab or an `aios-local://` page.
 */
import type { WebTab } from '@shared/web-tabs.js'
import { isWebViewerUrl } from '@shared/open-external.js'

/** One of the AI's tabs, as the gateway sees it. */
export interface AgentTab {
  readonly tabId: string
  readonly url: string
  readonly title: string
}

/**
 * Where `browserNavigate` goes: a URL (through `WebViewHost.load`) or a step in the tab's own history. `expect` is the URL of that step
 * the gateway judged before moving (review: the step is refused if the entry changed since).
 */
export type AgentNavigateTarget =
  | { readonly url: string }
  | { readonly action: 'back' | 'forward' | 'reload'; readonly expect?: string }

/** The AI's tabs of a row, in row order. */
export function agentTabsOf(tabs: readonly WebTab[]): readonly AgentTab[] {
  return tabs.flatMap((tab) =>
    tab.opener === 'agent' && isWebViewerUrl(tab.url) ? [{ tabId: tab.id, url: tab.url, title: tab.title }] : []
  )
}

export type AgentTabPick =
  | { readonly ok: true; readonly tab: AgentTab }
  | { readonly ok: false; readonly reason: 'none' | 'not-agent' | 'no-such-tab' }

/**
 * The tab a `browser*` call means. With `tabId`: that tab, only if it is one of the AI's (a person's tab of the row is `not-agent`). Without:
 * the AI's tab some window shows now, else the AI's most recent tab (the last in the row).
 */
export function pickAgentTab(
  agentTabs: readonly AgentTab[],
  rowTabIds: readonly string[],
  tabId: string | null,
  shown: (tabId: string) => boolean
): AgentTabPick {
  if (tabId !== null) {
    const tab = agentTabs.find((item) => item.tabId === tabId)
    if (tab !== undefined) return { ok: true, tab }
    return { ok: false, reason: rowTabIds.includes(tabId) ? 'not-agent' : 'no-such-tab' }
  }
  const front = agentTabs.find((item) => shown(item.tabId))
  if (front !== undefined) return { ok: true, tab: front }
  const last = agentTabs[agentTabs.length - 1]
  return last === undefined ? { ok: false, reason: 'none' } : { ok: true, tab: last }
}
