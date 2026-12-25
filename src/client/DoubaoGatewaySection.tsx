/**
 * Companion gateway identity section (login / logout + CLI account consistency).
 *
 * The gateway maintains a web login for HTTP-path quota, check-in and session
 * creation. This section lets the user sign the gateway in or out from the
 * panel and shows whether the gateway and Doubao CLI are logged into the same
 * Doubao account — the precondition for handing a gateway-created session to
 * `doubao --resume`.
 *
 * No cookie, token or admin secret is ever read or rendered here; only
 * non-secret summaries returned by GET/POST {DOUBAO_GATEWAY_AUTH_PATH}.
 *
 * @module dsh-connect-doubao-plus/client-gateway-section
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { DOUBAO_GATEWAY_AUTH_PATH } from './contract.ts'
import type { DoubaoGatewayAuthView } from './contract.ts'
import type { Translate } from './locales.ts'

const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

export function DoubaoGatewaySection({ t }: { t: Translate }): ReactElement {
  const [view, setView] = useState<DoubaoGatewayAuthView | null>(null)
  const [busy, setBusy] = useState(false)
  const [detail, setDetail] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(DOUBAO_GATEWAY_AUTH_PATH, { headers: { accept: 'application/json' } })
      if (res.ok) setView(await res.json() as DoubaoGatewayAuthView)
      else setDetail(`HTTP ${res.status}`)
    } catch (error) {
      setDetail((error as Error).message)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const act = useCallback(async (action: 'login' | 'logout', launchClient = false): Promise<void> => {
    setBusy(true)
    setDetail(null)
    try {
      const res = await fetch(DOUBAO_GATEWAY_AUTH_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action, ...(action === 'login' && launchClient ? { launch: true } : {}) }),
      })
      const body = await res.json() as DoubaoGatewayAuthView & { actionDetail?: string | null }
      setView(body)
      if (!res.ok || body.actionOk === false) setDetail(body.actionDetail ?? `HTTP ${res.status}`)
    } catch (error) {
      setDetail((error as Error).message)
    } finally {
      setBusy(false)
    }
  }, [])

  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('gateway.title')}</span>
        <span className="dbq-count">{view?.signedIn === true ? t('gateway.signedIn') : t('gateway.signedOut')}</span>
      </div>
      <div className="dbq-note">{t('gateway.note')}</div>
      {view?.signedIn === true && view.accountName !== null && (
        <div className="dbq-note">{t('gateway.account', { name: view.accountName })}</div>
      )}
      {view?.sameAccountAsCli === true && (
        <div className="dbq-note">{t('gateway.sameAccount', { id: view.gatewayUserId ?? '' })}</div>
      )}
      {view?.sameAccountAsCli === false && (
        <div className="dbq-note dbq-warn">{t('gateway.differentAccount')}</div>
      )}
      {/* Fresh installs have no gateway running: say what the lifecycle did
          instead of leaving the user with a bare "fetch failed". */}
      {view?.lifecycle !== undefined && view.lifecycle.action !== 'already-running' && (
        <div className={view.lifecycle.reachable ? 'dbq-note' : 'dbq-note dbq-warn'}>
          {view.lifecycle.action === 'started'
            ? t('gateway.lifecycleStarted')
            : view.lifecycle.action === 'python-missing'
              ? t('gateway.lifecyclePython')
              : view.lifecycle.gatewayDir === null
                ? t('gateway.lifecycleMissing')
                : (view.lifecycle.detail ?? t('gateway.lifecycleRunning'))}
        </div>
      )}
      {view?.lifecycle !== undefined && (
        <div className="dbq-note">{t('gateway.lifecycleDataDir', { path: view.lifecycle.dataDir })}</div>
      )}
      <div className="dbq-row">
        <div className="dbq-row-head">
          <button
            type="button"
            className="dbq-btn"
            disabled={busy || view?.signedIn === true}
            onClick={() => void act('login')}
          >
            {t('gateway.login')}
          </button>
          <button
            type="button"
            className="dbq-btn"
            disabled={busy || view?.signedIn === true}
            onClick={() => void act('login', true)}
          >
            {t('gateway.loginClient')}
          </button>
          <button
            type="button"
            className="dbq-btn"
            disabled={busy || view?.signedIn !== true}
            onClick={() => void act('logout')}
          >
            {t('gateway.logout')}
          </button>
        </div>
        <div className="dbq-note">{t('gateway.loginHint')}</div>
      </div>
      {(detail !== null || view?.detail != null) && (
        <div className="dbq-note dbq-warn">{detail ?? view?.detail}</div>
      )}
    </div>
  )
}
