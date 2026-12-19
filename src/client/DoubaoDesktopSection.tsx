/**
 * The desktop-client bridge switch.
 *
 * Its own component rather than a block inside the card, for the same reason the
 * imagegen and accounts sections are: this block owns a request lifecycle (read
 * on mount, write on toggle) and is the only place that knows the switch lives
 * in a DIFFERENT file from the rest of the settings.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { DOUBAO_DESKTOP_PATH, type DoubaoDesktopView } from './contract.ts'
import type { Translate } from './locales.ts'

const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

export function DoubaoDesktopSection({ t }: { t: Translate }): ReactElement | null {
  const [view, setView] = useState<DoubaoDesktopView | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(DOUBAO_DESKTOP_PATH, { signal: controller.signal })
        if (!response.ok) return
        const next = await response.json() as DoubaoDesktopView
        if (!controller.signal.aborted) setView(next)
      } catch {
        // An older host without this route renders no block at all, which is
        // better than a permanent error banner for a feature it cannot offer.
      }
    })()
    return () => controller.abort()
  }, [])

  const toggle = useCallback(async (next: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch(DOUBAO_DESKTOP_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ enabled: next }),
      })
      const detail = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` })) as {
        ok?: boolean
        error?: string
      } & Partial<DoubaoDesktopView>
      if (!response.ok || detail.ok !== true) {
        throw new Error(detail.error ?? `HTTP ${String(response.status)}`)
      }
      setView(detail as DoubaoDesktopView)
      setNotice(next ? t('desktop.on') : t('desktop.off'))
    } catch (failure: unknown) {
      setError(t('desktop.failed', { reason: (failure as Error)?.message ?? 'unknown error' }))
    } finally {
      setBusy(false)
    }
  }, [t])

  // Nothing to configure when the route is absent: an empty block would be a
  // section title with no content under it.
  if (view === undefined) return null

  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('desktop.title')}</span>
        <span className="dbq-count">{view.enabled ? t('desktop.enabled') : t('desktop.disabled')}</span>
      </div>
      <div className="dbq-note">{t('desktop.note')}</div>
      <label className="dbq-model">
        <input
          type="checkbox"
          checked={view.enabled}
          disabled={busy || view.envOverride !== null}
          onChange={event => void toggle(event.currentTarget.checked)}
        />
        <span className="dbq-model-main">
          <span className="dbq-model-name"><span>{t('desktop.toggle')}</span></span>
        </span>
      </label>
      {/* The environment wins at request time, so say so instead of letting the
          user toggle a value nothing reads. */}
      {view.envOverride === 'off' && <div className="dbq-note dbq-warn">{t('desktop.envOff')}</div>}
      {view.envOverride === 'on' && <div className="dbq-note dbq-warn">{t('desktop.envOn')}</div>}
      {!view.available && <div className="dbq-note dbq-warn">{t('desktop.unavailable')}</div>}
      {view.available && view.appPath !== null && (
        <div className="dbq-note">{t('desktop.appPath', { path: view.appPath })}</div>
      )}
      {view.enabled && <div className="dbq-note">{t('desktop.textOnly')}</div>}
      {/* Enabled-only: this is the behaviour a user is opting into, and it is
          also the one that needs the warning below it. */}
      {view.enabled && <div className="dbq-note">{t('desktop.localFiles')}</div>}
      {view.enabled && <div className="dbq-note dbq-warn">{t('desktop.localFilesWarn')}</div>}
      {view.enabled && <div className="dbq-note">{t('desktop.loginHint')}</div>}
      {notice !== null && <div className="dbq-note">{notice}</div>}
      {error !== null && <span className="dbq-error">{error}</span>}
    </div>
  )
}

export default DoubaoDesktopSection
