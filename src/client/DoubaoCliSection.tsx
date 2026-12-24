/**
 * The Doubao CLI (ACP dependency) management section.
 *
 * Its own component for the same reason the desktop/imagegen/accounts sections
 * are: it owns a request lifecycle (read on mount, install/login on click, poll
 * while a background job runs) and is the only place that knows the CLI route
 * lives in a different file. The chat transport is ACP-only, so this section is
 * how a user installs the dependency and signs the CLI in.
 *
 * Nothing here reads or stores a cookie: the card shows an install status, a
 * version, a login boolean, and a one-time QR scan image. The CLI owns its
 * session.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import {
  DOUBAO_CLI_PATH,
  type DoubaoCliInstallView,
  type DoubaoCliLoginView,
  type DoubaoCliStatusView,
  type DoubaoCliView,
} from './contract.ts'
import type { Translate } from './locales.ts'

const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const
const POLL_MS = 2_000

export function DoubaoCliSection({ t }: { t: Translate }): ReactElement | null {
  const [view, setView] = useState<DoubaoCliView | undefined>(undefined)
  const [login, setLogin] = useState<DoubaoCliLoginView | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const stopPoll = useCallback((): void => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])

  // Read the CLI status on mount; if an install is already running, poll it.
  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(DOUBAO_CLI_PATH, { signal: controller.signal })
        if (!response.ok) return
        const next = await response.json() as DoubaoCliView
        if (controller.signal.aborted) return
        setView(next)
        if (next.install.state === 'installing') {
          pollRef.current = setInterval(async () => {
            try {
              const r = await fetch(DOUBAO_CLI_PATH)
              if (!r.ok) return
              const v = await r.json() as DoubaoCliView
              setView(v)
              if (v.install.state !== 'installing') stopPoll()
            } catch { /* keep polling */ }
          }, POLL_MS)
        }
      } catch {
        // An older host without this route renders no block at all.
      }
    })()
    return () => { controller.abort(); stopPoll() }
  }, [stopPoll])

  // Poll a pending login scan until it lands (or the component unmounts).
  const startLoginPoll = useCallback((): void => {
    stopPoll()
    pollRef.current = setInterval(async () => {
      try {
        const response = await fetch(DOUBAO_CLI_PATH, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
          body: JSON.stringify({ action: 'poll' }),
        })
        if (!response.ok) return
        const detail = await response.json() as { login?: DoubaoCliLoginView }
        const next = detail.login
        if (next === undefined) return
        setLogin(next)
        if (next.loggedIn) stopPoll()
      } catch { /* keep polling */ }
    }, POLL_MS)
  }, [stopPoll])

  const install = useCallback(async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(DOUBAO_CLI_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'install' }),
      })
      const detail = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` })) as {
        install?: DoubaoCliInstallView
        error?: string
      }
      if (!response.ok) throw new Error(detail.error ?? `HTTP ${String(response.status)}`)
      if (detail.install !== undefined) setView((prev) => ({
        status: prev?.status ?? { ok: true, installed: false, version: null, loggedIn: false, userId: null, detail: null },
        install: detail.install as DoubaoCliInstallView,
        platform: prev?.platform ?? '',
        installHint: prev?.installHint ?? '',
      }))
      stopPoll()
      pollRef.current = setInterval(async () => {
        try {
          const r = await fetch(DOUBAO_CLI_PATH)
          if (!r.ok) return
          const v = await r.json() as DoubaoCliView
          setView(v)
          if (v.install.state !== 'installing') {
            stopPoll()
            if (v.install.state === 'error') setError(v.install.error ?? t('cli.installFailed'))
          }
        } catch { /* keep polling */ }
      }, POLL_MS)
    } catch (failure: unknown) {
      setError(t('cli.installFailed', { reason: (failure as Error)?.message ?? 'unknown error' }))
    } finally {
      setBusy(false)
    }
  }, [t, stopPoll])

  const beginLogin = useCallback(async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(DOUBAO_CLI_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'login' }),
      })
      const detail = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` })) as {
        login?: DoubaoCliLoginView
        error?: string
      }
      if (!response.ok) throw new Error(detail.error ?? `HTTP ${String(response.status)}`)
      const next = detail.login
      if (next === undefined) throw new Error(t('cli.loginFailed'))
      setLogin(next)
      if (next.alreadyLoggedIn || next.loggedIn) {
        setView((prev) => prev === undefined ? prev : { ...prev, status: { ...prev.status, loggedIn: true } })
      } else {
        startLoginPoll()
      }
    } catch (failure: unknown) {
      setError(t('cli.loginFailed', { reason: (failure as Error)?.message ?? 'unknown error' }))
    } finally {
      setBusy(false)
    }
  }, [t, startLoginPoll])

  /** Sign the CLI out (`doubao logout`), then re-read the status. */
  const logout = useCallback(async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(DOUBAO_CLI_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'logout' }),
      })
      const detail = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` })) as {
        logout?: { ok: boolean; detail: string | null }
        error?: string
      }
      if (!response.ok) throw new Error(detail.error ?? `HTTP ${String(response.status)}`)
      if (detail.logout !== undefined && !detail.logout.ok) {
        throw new Error(detail.logout.detail ?? 'logout failed')
      }
      const r = await fetch(DOUBAO_CLI_PATH)
      if (r.ok) setView(await r.json() as DoubaoCliView)
    } catch (failure: unknown) {
      setError(t('cli.logoutFailed', { reason: (failure as Error)?.message ?? 'unknown error' }))
    } finally {
      setBusy(false)
    }
  }, [t])

  /** Copy the current error text to the clipboard, for pasting into a bug report. */
  const copyError = useCallback(async (): Promise<void> => {
    const text = error
      ?? view?.install.error
      ?? login?.detail
      ?? view?.status.detail
      ?? ''
    if (text === '') return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard unavailable (insecure context / denied): fall back to a no-op.
    }
  }, [error, view, login])

  // Nothing to show when the route is absent: an empty block would be a title
  // with no content under it.
  if (view === undefined) return null

  const status = view.status
  const installing = view.install.state === 'installing'
  const loginPending = login !== undefined && !login.alreadyLoggedIn && !login.loggedIn

  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('cli.title')}</span>
        <span className="dbq-count">
          {status.loggedIn ? t('cli.signedIn') : status.installed ? t('cli.installedNotSignedIn') : t('cli.notInstalled')}
        </span>
      </div>
      <div className="dbq-note">{t('cli.note')}</div>

      <div className="dbq-note">{t('cli.platform', { platform: view.platform })}</div>
      {status.installed && status.version !== null && (
        <div className="dbq-note">{t('cli.version', { version: status.version })}</div>
      )}
      {!status.installed && view.installHint !== '' && (
        <div className="dbq-note dbq-install-hint">
          <div>{t('cli.installHint')}</div>
          <pre className="dbq-install-cmd">{view.installHint}</pre>
        </div>
      )}

      <div className="dbq-actions">
        {!status.installed && (
          <button type="button" className="dbq-btn dbq-primary" disabled={busy || installing} onClick={() => void install()}>
            {installing ? t('cli.installing') : t('cli.install')}
          </button>
        )}
        {status.installed && !status.loggedIn && (
          <button type="button" className="dbq-btn dbq-primary" disabled={busy} onClick={() => void beginLogin()}>
            {t('cli.login')}
          </button>
        )}
        {status.loggedIn && (
          <>
            <span className="dbq-badge">{t('cli.signedInBadge', { userId: status.userId ?? '' })}</span>
            <button type="button" className="dbq-btn" disabled={busy} onClick={() => void logout()}>
              {t('cli.logout')}
            </button>
          </>
        )}
      </div>

      {installing && <div className="dbq-note">{t('cli.installingNote')}</div>}
      {view.install.state === 'error' && <span className="dbq-error">{view.install.error}</span>}

      {loginPending && login?.qrImageBase64 !== null && login?.qrImageBase64 !== undefined && (
        <div className="dbq-qr">
          <img
            src={`data:image/png;base64,${login.qrImageBase64}`}
            alt={t('cli.qrAlt')}
            width={200}
            height={200}
            style={{ borderRadius: 8, background: '#fff', padding: 6 }}
          />
          <div className="dbq-note">{login.detail ?? t('cli.scanHint')}</div>
          <button type="button" className="dbq-btn dbq-btn-small" onClick={() => { stopPoll(); setLogin(undefined) }}>
            {t('cli.cancelLogin')}
          </button>
        </div>
      )}
      {loginPending && login?.qrImageBase64 == null && (
        <div className="dbq-note">{login?.detail ?? t('cli.generatingQr')}</div>
      )}
      {login !== undefined && login.loggedIn && (
        <div className="dbq-note">{t('cli.loginSuccess')}</div>
      )}

      {error !== null && (
        <div className="dbq-actions">
          <span className="dbq-error">{error}</span>
          <button type="button" className="dbq-btn dbq-btn-small" onClick={() => void copyError()}>
            {copied ? t('cli.copied') : t('cli.copyError')}
          </button>
        </div>
      )}
    </div>
  )
}

export default DoubaoCliSection
