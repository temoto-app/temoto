/**
 * @vitest-environment jsdom
 *
 * TODO 1366: a Gmail draft link in an answer opens in the ViewerPane's Web view, not in the OS browser.
 *
 * The shapes below are the ones that actually reach answers: the Gmail connector's `viewUrl` (`?authuser=<address>#all?compose=…`,
 * the ids joined by `%2B`), a thread link with `|` in the fragment, the `/u/<n>/` forms and the plugin's own `#all/<threadId>` (trigger).
 * Each is followed through the same steps as a real click: the answer's Markdown is rendered (`linkPaths` / `math` on, as in
 * ThreadPane), the `href` of the anchor is dispatched by `linkAction` and `webLinkTarget`, and main re-validates it with
 * `isWebViewerUrl` / `navigationDecision`. A plain click must end in the viewer; shift / ⌘ / Ctrl stay the explicit way out (TODO 400).
 */
import { describe, expect, it } from 'vitest'
import { renderMarkdown } from '../src/shared/markdown/render.js'
import { linkAction } from '../src/shared/link.js'
import { isEmbedRefusedLogin, isWebViewerUrl, webLinkTarget } from '../src/shared/open-external.js'
import { navigationDecision } from '../src/main/web/host.js'

const ID = 'r3589117916011773873'
const MSG = 'r-1015678043705251345'

const DRAFT_URLS: readonly string[] = [
  `https://mail.google.com/mail/?authuser=someone@gmail.com#all?compose=thread-a:${ID}%2Bmsg-a:${MSG}`,
  `https://mail.google.com/mail/?authuser=someone@gmail.com#all/thread-a:${ID}|msg-a:${MSG}`,
  `https://mail.google.com/mail/?authuser=someone@gmail.com#all/thread-f:${ID}`,
  `https://mail.google.com/mail/u/0/#drafts?compose=${ID}`,
  `https://mail.google.com/mail/u/0/#drafts/${ID}`,
  `https://mail.google.com/mail/u/1/#all/${ID}`,
  `https://mail.google.com/mail/?authuser=1#all/${ID}`
]

/** How an answer may carry the URL: bare (linkify), a Markdown link, an autolink, after a label, inside a list. */
const SOURCES = (url: string): readonly string[] => [
  url,
  `[下書き](${url})`,
  `<${url}>`,
  `下書き: ${url}`,
  `- 下書き：${url}`,
  `リンクは次のとおりです。\n\n${url}\n\n**下書きの内容**`
]

function anchorHrefs(source: string): string[] {
  const host = document.createElement('div')
  host.innerHTML = renderMarkdown(source, { linkPaths: true, math: true }).html
  return [...host.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '')
}

describe('TODO 1366: Gmail draft links in an answer', () => {
  it('every draft link shape renders as one anchor, and a plain click opens it in the viewer', () => {
    for (const url of DRAFT_URLS) {
      for (const source of SOURCES(url)) {
        const hrefs = anchorHrefs(source)
        expect(hrefs, source).toHaveLength(1)
        const href = hrefs[0]!
        expect(new URL(href).host, source).toBe('mail.google.com')
        expect(linkAction(href), source).toBe('external')
        expect(webLinkTarget(href.trim()), source).toBe('viewer')
        // main re-validates the same value (`web.load`, `will-navigate`).
        expect(isWebViewerUrl(href.trim()), source).toBe(true)
        expect(navigationDecision(href.trim()), source).toBe('allow')
        // Gmail itself is not a login screen: only `accounts.google.com`'s sign-in pages are sent outside (TODO 857).
        expect(isEmbedRefusedLogin(href.trim()), source).toBe(false)
      }
    }
  })

  it('the address in authuser= is not split off into a mailto: link', () => {
    const hrefs = anchorHrefs(`下書き: ${DRAFT_URLS[0]!}`)
    expect(hrefs.some((href) => href.startsWith('mailto:'))).toBe(false)
  })

  it('shift / ⌘ / Ctrl + click still go to the OS browser (unchanged, TODO 400)', () => {
    const href = anchorHrefs(DRAFT_URLS[0]!)[0]!
    expect(webLinkTarget(href, { shiftKey: true })).toBe('external')
    expect(webLinkTarget(href, { metaKey: true })).toBe('external')
    expect(webLinkTarget(href, { ctrlKey: true })).toBe('external')
  })
})
