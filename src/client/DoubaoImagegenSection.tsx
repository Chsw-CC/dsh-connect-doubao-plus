import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { DOUBAO_IMAGEGEN_PATH, type DoubaoImagegenView } from './contract.ts'
import type { Translate } from './locales.ts'

type ImagegenChange = { action: 'enable' | 'disable' }
  | { action: 'configure'; port: number; token?: string }

type ImagegenAction = ImagegenChange | { action: 'copy-key' }

const REQUEST_TIMEOUT_MS = 10_000

async function requestImagegen<T>(action?: ImagegenAction, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetch(DOUBAO_IMAGEGEN_PATH, {
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    ...(action === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
      body: JSON.stringify(action),
    }),
  })
  const reply = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null
  if (!response.ok || reply?.ok !== true) throw new Error(reply?.error ?? `HTTP ${response.status}`)
  return reply as T
}

export function DoubaoImagegenSection({ t }: { t: Translate }): ReactElement {
  const [view, setView] = useState<DoubaoImagegenView>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const [feedback, setFeedback] = useState<string>()
  const [portDraft, setPortDraft] = useState<string>()
  const [keyDraft, setKeyDraft] = useState('')
  const [manualKey, setManualKey] = useState<string>()

  const load = useCallback(async (signal?: AbortSignal) => {
    setPending(true)
    setError(undefined)
    try {
      const status = await requestImagegen<DoubaoImagegenView>(undefined, signal)
      if (!signal?.aborted) setView(status)
    } catch (failure) {
      if (!signal?.aborted) setError((failure as Error).message)
    } finally {
      if (!signal?.aborted) setPending(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const update = async (action: ImagegenChange) => {
    setPending(true)
    setError(undefined)
    setFeedback(undefined)
    setManualKey(undefined)
    try {
      setView(await requestImagegen<DoubaoImagegenView>(action))
      setPortDraft(undefined)
      setKeyDraft('')
      if (action.action === 'configure') setFeedback(t('imagegen.saved'))
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setPending(false)
    }
  }

  const copy = async (value: string, isKey = false) => {
    try {
      await navigator.clipboard.writeText(value)
      setManualKey(undefined)
      setFeedback(t('imagegen.copied'))
    } catch {
      if (isKey) setManualKey(value)
      setFeedback(t('imagegen.copyManually'))
    }
  }

  const copyKey = async () => {
    setPending(true)
    setError(undefined)
    setFeedback(undefined)
    setManualKey(undefined)
    try {
      const { key } = await requestImagegen<{ key: string }>({ action: 'copy-key' })
      await copy(key, true)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setPending(false)
    }
  }

  const port = portDraft ?? String(view?.port ?? 0)
  const baseUrl = view?.baseUrl ?? null

  const save = () => {
    const value = Number(port)
    if (!/^\d+$/.test(port.trim()) || (value !== 0 && (value < 1024 || value > 65535))) {
      setError(t('imagegen.invalidPort'))
      return
    }
    const token = keyDraft.trim()
    if (token !== '' && !/^[\x21-\x7e]+$/.test(token)) {
      setError(t('imagegen.invalidKey'))
      return
    }
    void update({ action: 'configure', port: value, ...(token === '' ? {} : { token }) })
  }

  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('imagegen.title')}</span>
        {view && <span className="dbq-count">{t(view.enabled ? 'imagegen.enabled' : 'imagegen.disabled')}</span>}
      </div>
      <div className="dbq-note dbq-warn">{t('risk.webPathWarn')}</div>
      {view === undefined ? (
        error === undefined
          ? <span className="dbq-note" role="status">{t('imagegen.loading')}</span>
          : <div className="dbq-actions"><button type="button" className="dbq-btn" onClick={() => void load()}>{t('imagegen.retry')}</button></div>
      ) : !view.enabled ? (
        <>
          <div className="dbq-note">{t('imagegen.note')}</div>
          <div className="dbq-actions">
            <button type="button" className="dbq-btn dbq-primary" disabled={pending} onClick={() => void update({ action: 'enable' })}>
              {pending ? t('imagegen.saving') : t('imagegen.enable')}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="dbq-note">{t('imagegen.connect')}</div>
          {baseUrl === null ? (
            <div className="dbq-actions">
              <span className="dbq-note">{t('imagegen.actualUnknown')}</span>
              <button type="button" className="dbq-btn" disabled={pending} onClick={() => void load()}>{t('imagegen.retry')}</button>
            </div>
          ) : (
            <label className="dbq-row">
              <span className="dbq-label">Base URL</span>
              <input className="dbq-input" value={baseUrl} readOnly onFocus={event => event.currentTarget.select()} />
            </label>
          )}
          <div className="dbq-actions">
            {baseUrl !== null && <button type="button" className="dbq-btn dbq-primary" disabled={pending} onClick={() => void copy(baseUrl)}>{t('imagegen.copyUrl')}</button>}
            {view.keyAvailable && <button type="button" className="dbq-btn" disabled={pending} onClick={() => void copyKey()}>{t('imagegen.copyKey')}</button>}
            <span className="dbq-note">{t('imagegen.model')} <code>{view.model}</code></span>
          </div>
          {!view.keyAvailable && <div className="dbq-note">{t('imagegen.externalKey')}</div>}
          {manualKey !== undefined && (
            <label className="dbq-row">
              <span className="dbq-label">API Key</span>
              <input className="dbq-input" value={manualKey} autoComplete="off" readOnly onFocus={event => event.currentTarget.select()} />
            </label>
          )}
          {view.restartRequired ? <div className="dbq-note">{t('imagegen.restartNeeded')}</div>
            : view.port !== 0 && baseUrl !== null && view.origin !== `http://127.0.0.1:${view.port}`
              ? <div className="dbq-note">{t('imagegen.portFallback', { port: view.port })}</div>
              : null}
          <details>
            <summary>{t('imagegen.advanced')}</summary>
            <div className="dbq-row">
              <label className="dbq-row-head">
                <span className="dbq-label">{t('imagegen.port')}</span>
                <input className="dbq-input" type="number" min={0} max={65535} step={1} value={port} disabled={pending} onChange={event => setPortDraft(event.currentTarget.value)} />
              </label>
              <label className="dbq-row-head">
                <span className="dbq-label">{t('imagegen.token')}</span>
                <input className="dbq-input" type="password" value={keyDraft} disabled={pending} autoComplete="off" placeholder={t('imagegen.tokenPlaceholder')} onChange={event => setKeyDraft(event.currentTarget.value)} />
              </label>
              <div className="dbq-actions">
                <button type="button" className="dbq-btn" disabled={pending || (port === String(view.port) && keyDraft.trim() === '')} onClick={save}>{t('imagegen.apply')}</button>
                <button type="button" className="dbq-btn" disabled={pending} onClick={() => void update({ action: 'disable' })}>{t('imagegen.disable')}</button>
              </div>
              <div className="dbq-note">{t('imagegen.disableNote')}</div>
            </div>
          </details>
        </>
      )}
      {error !== undefined && <span className="dbq-error" role="alert">{error}</span>}
      {feedback !== undefined && <span className="dbq-saved" role="status">{feedback}</span>}
    </div>
  )
}
