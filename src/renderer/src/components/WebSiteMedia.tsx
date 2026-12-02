/**
 * Microphone / camera for the Web view's sites (TODO 1370, ARCHITECTURE 5.2.1): the band under the address bar and the page info
 * button left of the address. Owner decision 2026-12-02: the first request asks in the band, the answer is remembered per site,
 * and the page info shows and changes it. No native dialog.
 *
 * Nothing is decided here. The band answers by the question's id, and the page info sends the origin it showed; main re-validates
 * both against its own view of the window's current page (`src/main/web/media-permissions.ts`).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  WEB_MEDIA_KINDS,
  mediaKindsLabel,
  type WebMediaKind,
  type WebMediaSetting,
  type WebMediaState,
  type WebSiteMediaInfo
} from '@shared/web-media.js'
import { useT } from '../i18n/index.js'
import { claimEscape } from '../escape-claim.js'
import { Tooltip } from './Tooltip.js'
import { CloseIcon } from '../icons/CloseIcon.js'
import { WebCameraIcon, WebMicIcon, WebSiteInfoIcon } from '../icons/WebSiteInfoIcon.js'

/**
 * How long a new question's buttons stay inert. The band appears where the page's top edge was, so a page could time its request to
 * land the user's click on "Allow" (Chrome delays its prompt's input the same way).
 */
const MEDIA_BAND_ARM_MS = 600

/** The question of the shown page, or the "allow the app in System Settings" notice. Nothing when there is neither. */
export function WebMediaBand({ state }: { readonly state: WebMediaState }): React.JSX.Element | null {
  const t = useT()
  const prompt = state.prompt
  const promptId = prompt?.id ?? null
  const [armedFor, setArmedFor] = useState<string | null>(null)
  useEffect(() => {
    if (promptId === null) return
    const timer = setTimeout(() => setArmedFor(promptId), MEDIA_BAND_ARM_MS)
    return () => clearTimeout(timer)
  }, [promptId])
  if (prompt !== null) {
    const armed = armedFor === prompt.id
    const label = mediaKindsLabel(prompt.kinds)
    if (label === null) return null
    const answer = (value: 'allow' | 'block' | 'dismiss'): void => {
      void window.aios.web.answerMedia(prompt.id, value)
    }
    return (
      <div className="viewer-banner web-media-band" role="status">
        <span>{t(`web.media.ask.${label}`, { host: prompt.host })}</span>
        <button type="button" className="web-media-allow" disabled={!armed} onClick={() => answer('allow')}>
          {t('web.media.allow')}
        </button>
        <button type="button" className="web-media-block" disabled={!armed} onClick={() => answer('block')}>
          {t('web.media.block')}
        </button>
        <Tooltip content={t('web.media.dismiss')}>
          <button
            type="button"
            className="icon-button web-media-dismiss"
            aria-label={t('web.media.dismiss')}
            onClick={() => answer('dismiss')}
          >
            <CloseIcon />
          </button>
        </Tooltip>
      </div>
    )
  }
  const blocked = mediaKindsLabel(state.osBlocked)
  if (blocked === null) return null
  const first: WebMediaKind = state.osBlocked[0] ?? 'microphone'
  return (
    <div className="viewer-banner web-media-band" role="status">
      <span>{t(`web.media.os.${blocked}`)}</span>
      <button type="button" onClick={() => void window.aios.app.openSystemSettings(first)}>
        {t('web.media.os.open')}
      </button>
      <Tooltip content={t('common.close')}>
        <button
          type="button"
          className="icon-button web-media-dismiss"
          aria-label={t('common.close')}
          onClick={() => void window.aios.web.dismissMediaNotice()}
        >
          <CloseIcon />
        </button>
      </Tooltip>
    </div>
  )
}

interface Anchor {
  readonly left: number
  readonly top: number
}

/**
 * The page info button (always shown for a loaded page). Its icon is the microphone / camera while this page has been allowed one
 * (the mark), otherwise the sliders. Opening it asks main for the site's current settings; a change asks for a reload, since a
 * page keeps what it already holds (and a newly allowed page has to ask again).
 */
export function WebSiteInfoButton({
  granted,
  onReload
}: {
  readonly granted: readonly WebMediaKind[]
  readonly onReload: () => void
}): React.JSX.Element {
  const t = useT()
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const [info, setInfo] = useState<WebSiteMediaInfo | null>(null)
  const [changed, setChanged] = useState(false)
  const root = useRef<HTMLSpanElement | null>(null)

  const close = useCallback(() => {
    setAnchor(null)
    setInfo(null)
    setChanged(false)
  }, [])

  useEffect(() => {
    if (anchor === null) return
    const onDown = (event: PointerEvent): void => {
      if (root.current !== null && !root.current.contains(event.target as Node)) close()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      claimEscape(event)
      close()
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [anchor, close])

  const toggle = (event: React.MouseEvent<HTMLButtonElement>): void => {
    if (anchor !== null) {
      close()
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    setAnchor({ left: Math.max(4, rect.left), top: rect.bottom + 4 })
    void window.aios.web.mediaSite().then(
      (site) => setInfo(site),
      () => setInfo(null)
    )
  }

  const change = (kind: WebMediaKind, setting: WebMediaSetting): void => {
    const origin = info?.origin
    if (origin === null || origin === undefined) return
    void window.aios.web.setMediaSite(origin, kind, setting).then((next) => {
      if (next === null) return
      setInfo(next)
      setChanged(true)
    })
  }

  const grantedLabel = mediaKindsLabel(granted)
  const label = grantedLabel === null ? t('web.site.info') : `${t('web.site.info')} — ${t(`web.site.granted.${grantedLabel}`)}`

  return (
    <span className="web-site-info" ref={root}>
      <Tooltip content={label}>
        <button
          type="button"
          className={`icon-button web-site-info-button${grantedLabel === null ? '' : ' granted'}`}
          aria-label={label}
          aria-expanded={anchor !== null}
          aria-haspopup="dialog"
          onClick={toggle}
        >
          {granted.includes('camera') ? <WebCameraIcon /> : granted.includes('microphone') ? <WebMicIcon /> : <WebSiteInfoIcon />}
        </button>
      </Tooltip>
      {anchor === null ? null : (
        <div
          className="web-site-popover"
          role="dialog"
          aria-label={t('web.site.info')}
          style={{ left: anchor.left, top: anchor.top }}
        >
          {info === null ? null : (
            <>
              <div className="web-site-host">{info.host}</div>
              {info.origin === null ? (
                <p className="web-site-note">{t('web.site.httpsOnly')}</p>
              ) : (
                WEB_MEDIA_KINDS.map((kind) => (
                  <label className="web-site-row" key={kind}>
                    <span>{t(`web.site.${kind}`)}</span>
                    <select
                      value={info[kind]}
                      onChange={(event) => change(kind, event.target.value as WebMediaSetting)}
                    >
                      <option value="ask">{t('web.site.ask')}</option>
                      <option value="allow">{t('web.site.allow')}</option>
                      <option value="block">{t('web.site.block')}</option>
                    </select>
                  </label>
                ))
              )}
              {grantedLabel === null ? null : <p className="web-site-note">{t(`web.site.granted.${grantedLabel}`)}</p>}
              {changed ? (
                <div className="web-site-reload">
                  <span>{t('web.site.reloadHint')}</span>
                  <button
                    type="button"
                    onClick={() => {
                      close()
                      onReload()
                    }}
                  >
                    {t('web.reload')}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      )}
    </span>
  )
}
