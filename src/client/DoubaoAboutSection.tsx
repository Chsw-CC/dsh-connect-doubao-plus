/**
 * The About tab: what this plugin is, where the repository lives, and how to
 * reach the QQ group.
 *
 * Deliberately static — no route is polled, nothing here can spend quota, and
 * the only network request is the QR image itself. That keeps the tab safe to
 * leave open and cheap on a settings page that already polls quota elsewhere.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import {
  DOUBAO_QQ_GROUP_IMAGE_PATH,
  DOUBAO_QQ_GROUP_NUMBER,
  DOUBAO_QQ_GROUP_URL,
  DOUBAO_REPO_ISSUES_URL,
  DOUBAO_REPO_STAR_URL,
  DOUBAO_REPO_URL,
} from './contract.ts'
import type { Translate } from './locales.ts'

/** Features worth naming on a page whose reader already installed the plugin. */
const FEATURE_KEYS = [
  'about.feature.models',
  'about.feature.quota',
  'about.feature.tools',
  'about.feature.project',
] as const

export interface DoubaoAboutProps {
  t: Translate
  /** Package version, shown as a quiet footer detail. */
  version?: string | undefined
}

export function DoubaoAboutSection({ t, version }: DoubaoAboutProps): ReactElement {
  const [qrFailed, setQrFailed] = useState(false)
  const [copied, setCopied] = useState(false)

  // The badge is a confirmation, not a state: clear it so the button returns to
  // its label instead of claiming a copy that happened a minute ago.
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  const copyNumber = useCallback(async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(DOUBAO_QQ_GROUP_NUMBER)
      setCopied(true)
    } catch {
      // Clipboard access can be denied (insecure context, no gesture): the
      // number is printed right beside the button, so failing silently here
      // leaves the user no worse off than before they clicked.
      setCopied(false)
    }
  }, [])

  return (
    <div className="dbq-about">
      <div className="dbq-about-hero">
        <div className="dbq-about-mark" aria-hidden="true">豆</div>
        <div className="dbq-about-lead">
          <div className="dbq-about-name">{t('card.title')}</div>
          <div className="dbq-about-tagline">{t('about.tagline')}</div>
        </div>
      </div>

      <p className="dbq-about-intro">{t('about.intro')}</p>

      <ul className="dbq-about-features">
        {FEATURE_KEYS.map(key => (
          <li key={key} className="dbq-about-feature">
            <span className="dbq-about-dot" aria-hidden="true" />
            <span>{t(key)}</span>
          </li>
        ))}
      </ul>

      <div className="dbq-about-star">
        <div className="dbq-about-star-copy">
          <div className="dbq-about-star-title">{t('about.star.title')}</div>
          <div className="dbq-about-star-body">{t('about.star.body')}</div>
        </div>
        <a
          className="dbq-about-star-button"
          href={DOUBAO_REPO_STAR_URL}
          target="_blank"
          rel="noreferrer noopener"
        >
          <span aria-hidden="true">★</span> {t('about.star.action')}
        </a>
      </div>

      <div className="dbq-about-links">
        <a className="dbq-about-link" href={DOUBAO_REPO_URL} target="_blank" rel="noreferrer noopener">
          {t('about.repo')}
        </a>
        <a className="dbq-about-link" href={DOUBAO_REPO_ISSUES_URL} target="_blank" rel="noreferrer noopener">
          {t('about.issues')}
        </a>
      </div>

      <div className="dbq-about-group">
        <div className="dbq-about-group-copy">
          <div className="dbq-about-group-title">{t('about.group.title')}</div>
          <p className="dbq-about-group-body">{t('about.group.body')}</p>
          <div className="dbq-about-group-number">
            <span className="dbq-about-group-label">{t('about.group.number')}</span>
            <a
              className="dbq-about-group-value"
              href={DOUBAO_QQ_GROUP_URL}
              target="_blank"
              rel="noreferrer noopener"
              title={t('about.group.join')}
            >
              {DOUBAO_QQ_GROUP_NUMBER}
            </a>
            <button type="button" className="dbq-about-copy" onClick={() => void copyNumber()}>
              {copied ? t('about.group.copied') : t('about.group.copy')}
            </button>
          </div>
          <a
            className="dbq-about-group-join"
            href={DOUBAO_QQ_GROUP_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            {t('about.group.join')}
          </a>
        </div>
        <div className="dbq-about-qr">
          {qrFailed ? (
            // The fallback is a LINK, not text: when the image cannot load the
            // clickable invite is the one thing that still gets the user in.
            <a
              className="dbq-about-qr-fallback"
              href={DOUBAO_QQ_GROUP_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              {t('about.group.qrFailed', { number: DOUBAO_QQ_GROUP_NUMBER })}
            </a>
          ) : (
            <a
              className="dbq-about-qr-link"
              href={DOUBAO_QQ_GROUP_URL}
              target="_blank"
              rel="noreferrer noopener"
              title={t('about.group.join')}
            >
              <img
                className="dbq-about-qr-image"
                src={DOUBAO_QQ_GROUP_IMAGE_PATH}
                alt={t('about.group.qrAlt', { number: DOUBAO_QQ_GROUP_NUMBER })}
                width={142}
                height={142}
                loading="lazy"
                decoding="async"
                onError={() => setQrFailed(true)}
              />
            </a>
          )}
        </div>
      </div>

      <div className="dbq-about-footer">
        {version === undefined || version === '' ? null : (
          <span className="dbq-about-version">{t('about.version', { version })}</span>
        )}
        <span className="dbq-about-license">{t('about.license')}</span>
      </div>
      <div className="dbq-about-credit">{t('about.footer')}</div>
    </div>
  )
}

export default DoubaoAboutSection
