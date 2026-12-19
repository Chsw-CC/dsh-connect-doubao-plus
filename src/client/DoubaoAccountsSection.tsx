/**
 * Account pool + activity log, rendered inside the settings card.
 *
 * Kept out of `DoubaoQuotaCard.tsx` on purpose: the card already carries quota,
 * check-in, model checklist and stats, and this block has its own fetch/write
 * lifecycle. One component per surface keeps a failed account read from
 * blanking the quota bars.
 *
 * @module dsh-connect-doubao-plus/client-accounts
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { Translate } from './locales.ts'
import {
  DOUBAO_ACCOUNTS_PATH,
  DOUBAO_ACTIVITY_PATH,
  DOUBAO_AUTH_PATH,
  DOUBAO_QUOTA_PATH,
  type DoubaoAccountsView,
  type DoubaoAccountView,
  type DoubaoActivityView,
  type DoubaoAuthView,
  type DoubaoImportResult,
} from './contract.ts'

const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({})) as { error?: unknown }
  if (!response.ok) {
    throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${String(response.status)}`)
  }
  return body as T
}

function formatTime(epoch: number): string {
  try {
    return new Date(epoch).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return '—'
  }
}

function outcomeClass(outcome: DoubaoActivityView['outcome']): string {
  if (outcome === 'success') return 'dbq-dot dbq-dot-ok'
  if (outcome === 'error') return 'dbq-dot dbq-dot-bad'
  if (outcome === 'partial') return 'dbq-dot dbq-dot-warn'
  return 'dbq-dot'
}

export interface DoubaoAccountsSectionProps {
  t: Translate
  canWrite: boolean
  /** Bumped by the parent after a sign-in so the registry is re-read. */
  revision?: number
  /** Called after a mutation so the parent can refresh quota/auth. */
  onChanged?: () => void
}

export function DoubaoAccountsSection({ t, canWrite, revision = 0, onChanged }: DoubaoAccountsSectionProps): ReactElement {
  const [accounts, setAccounts] = useState<DoubaoAccountsView | undefined>(undefined)
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [activity, setActivity] = useState<DoubaoActivityView[] | undefined>(undefined)
  const [activityError, setActivityError] = useState<string | null>(null)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const loadAccounts = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(DOUBAO_ACCOUNTS_PATH)
      const view = await readJson<DoubaoAccountsView>(response)
      setAccounts(view)
      setAccountsError(view.ok ? null : view.error)
    } catch (error: unknown) {
      setAccountsError((error as Error).message)
    }
  }, [])

  const loadActivity = useCallback(async (errorsOnly: boolean): Promise<void> => {
    try {
      const response = await fetch(`${DOUBAO_ACTIVITY_PATH}?limit=30${errorsOnly ? '&errors=1' : ''}`)
      const body = await readJson<{ entries: DoubaoActivityView[] }>(response)
      setActivity(body.entries)
      setActivityError(null)
    } catch (error: unknown) {
      setActivityError((error as Error).message)
    }
  }, [])

  useEffect(() => {
    // The accounts route only reports CACHED quota. Warm the active account's
    // reading first so the section does not open with a column of dashes; the
    // other rows fill in when the user presses 「刷新全部额度」.
    void (async () => {
      await fetch(DOUBAO_QUOTA_PATH).catch(() => undefined)
      await loadAccounts()
    })()
    void loadActivity(false)
  }, [loadAccounts, loadActivity, revision])

  const post = useCallback(async (action: string, payload: Record<string, unknown> = {}): Promise<unknown> => {
    const response = await fetch(DOUBAO_ACCOUNTS_PATH, {
      method: 'POST',
      headers: { ...WRITE_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ action, ...payload }),
    })
    return readJson<unknown>(response)
  }, [])

  const mutate = useCallback(async (action: string, payload: Record<string, unknown>, after?: (body: unknown) => void): Promise<void> => {
    if (!canWrite) return
    setBusy(action)
    setNotice(null)
    try {
      const body = await post(action, payload)
      if (body !== undefined && body !== null && typeof body === 'object' && 'accounts' in body) {
        setAccounts(body as DoubaoAccountsView)
      } else {
        await loadAccounts()
      }
      after?.(body)
      onChanged?.()
      void loadActivity(onlyErrors)
    } catch (error: unknown) {
      setAccountsError((error as Error).message)
    } finally {
      setBusy(null)
    }
  }, [canWrite, loadAccounts, loadActivity, onChanged, onlyErrors, post])

  /**
   * QR sign-in for ANOTHER account.
   *
   * The ordinary 「重新登录」 can reuse the login browser's current session,
   * which is fine for renewing but cannot add a second account. This action
   * tells the server to clear that browser first (action "add-account"), so the
   * official page offers the QR scan again; the scanned account joins the pool
   * without becoming the active one.
   */
  const onAddAccount = useCallback(async (): Promise<void> => {
    if (!canWrite) return
    setAdding(true)
    setAddError(null)
    setNotice(null)
    try {
      const response = await fetch(DOUBAO_AUTH_PATH, {
        method: 'POST',
        headers: { ...WRITE_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'add-account' }),
      })
      const body = await response.json().catch(() => ({})) as DoubaoAuthView & { error?: unknown }
      if (!response.ok) {
        throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${String(response.status)}`)
      }
      if (body.added?.ok !== true) {
        throw new Error(body.added?.error ?? body.detail ?? (typeof body.error === 'string' ? body.error : 'unknown error'))
      }
      setNotice(t('accounts.addOk', { label: body.added.label ?? '' }))
      await loadAccounts()
      onChanged?.()
      void loadActivity(onlyErrors)
    } catch (error: unknown) {
      setAddError(t('accounts.addFailed', { reason: (error as Error).message }))
    } finally {
      setAdding(false)
    }
  }, [canWrite, loadAccounts, loadActivity, onChanged, onlyErrors, t])

  const active = useMemo(
    () => accounts?.accounts.find((account) => account.active),
    [accounts],
  )

  const onTogglePool = (account: DoubaoAccountView, checked: boolean): void => {
    if (accounts === undefined) return
    const ids = new Set(accounts.poolIds)
    if (checked) ids.add(account.id)
    else ids.delete(account.id)
    void mutate('pool', {
      ids: [...ids],
      autoSwitch: accounts.autoSwitch && ids.size > 0,
    })
  }

  const onToggleAuto = (checked: boolean): void => {
    if (accounts === undefined) return
    const ids = accounts.poolIds.length > 0
      ? accounts.poolIds
      : accounts.accounts.filter((account) => account.signedIn).map((account) => account.id)
    if (checked && ids.length === 0) {
      setAccountsError(t('accounts.needPool'))
      return
    }
    void mutate('pool', { ids, autoSwitch: checked })
  }

  const onExport = async (): Promise<void> => {
    if (!canWrite) return
    if (typeof window !== 'undefined' && !window.confirm(t('accounts.exportWarning'))) return
    setBusy('export')
    setNotice(null)
    try {
      const body = await post('export') as {
        backup?: unknown
        skipped?: number
      }
      if (body.backup === undefined) throw new Error(t('accounts.exportEmpty'))
      const blob = new Blob([JSON.stringify(body.backup, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `dsh-doubao-accounts-${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
      if ((body.skipped ?? 0) > 0) setNotice(t('accounts.exportSkipped', { count: body.skipped ?? 0 }))
      void loadActivity(onlyErrors)
    } catch (error: unknown) {
      setAccountsError((error as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const onImportFile = async (file: File | undefined): Promise<void> => {
    if (file === undefined || !canWrite) return
    setBusy('import')
    setNotice(null)
    setAccountsError(null)
    try {
      const parsed = JSON.parse(await file.text()) as unknown
      const body = await post('import', { backup: parsed }) as DoubaoImportResult
      await loadAccounts()
      setNotice(t('accounts.importResult', {
        added: body.added,
        updated: body.updated,
        failed: body.failed.length,
      }))
      if (body.failed.length > 0) {
        setAccountsError(body.failed.map((row) => `${row.label}: ${row.reason}`).join('；'))
      }
      onChanged?.()
      void loadActivity(onlyErrors)
    } catch (error: unknown) {
      setAccountsError((error as Error).message)
    } finally {
      setBusy(null)
      if (fileRef.current !== null) fileRef.current.value = ''
    }
  }

  const onClearActivity = async (): Promise<void> => {
    if (!canWrite) return
    if (typeof window !== 'undefined' && !window.confirm(t('activity.clearConfirm'))) return
    try {
      const response = await fetch(DOUBAO_ACTIVITY_PATH, {
        method: 'POST',
        headers: { ...WRITE_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'clear' }),
      })
      await readJson<unknown>(response)
      setActivity([])
      setNotice(t('activity.cleared'))
    } catch (error: unknown) {
      setActivityError((error as Error).message)
    }
  }

  return (
    <>
      <div className="dbq-section">
        <div className="dbq-section-title">
          <span>{t('accounts.title')}</span>
          <span className="dbq-count">{t('accounts.count', { count: accounts?.accounts.length ?? 0 })}</span>
        </div>
        <div className="dbq-note">{t('accounts.note')}</div>
        {accountsError !== null && <div className="dbq-note dbq-warn">{accountsError}</div>}
        {notice !== null && <div className="dbq-note">{notice}</div>}

        <div className="dbq-actions dbq-account-add">
          <button
            type="button"
            className="dbq-btn dbq-primary"
            disabled={!canWrite || adding || busy !== null}
            onClick={() => void onAddAccount()}
          >
            {adding ? t('accounts.adding') : t('accounts.add')}
          </button>
          {adding && <span className="dbq-note">{t('accounts.addScanNote')}</span>}
        </div>
        {addError !== null && <div className="dbq-note dbq-warn">{addError}</div>}

        {accounts === undefined ? (
          <div className="dbq-note">{t('accounts.loading')}</div>
        ) : accounts.accounts.length === 0 ? (
          <div className="dbq-note">{t('accounts.empty')}</div>
        ) : (
          <div className="dbq-account-list">
            {accounts.accounts.map((account) => (
              <div
                key={account.id}
                className={`dbq-account-row${account.active ? ' dbq-account-row-active' : ''}`}
              >
                <div className="dbq-account-main">
                  <div className="dbq-account-name">
                    {renamingId === account.id ? (
                      <>
                        <input
                          className="dbq-input dbq-account-rename"
                          value={renameDraft}
                          maxLength={40}
                          onChange={(event) => setRenameDraft(event.target.value)}
                          aria-label={t('accounts.renamePrompt')}
                        />
                        <button
                          type="button"
                          className="dbq-btn dbq-btn-small"
                          disabled={busy !== null}
                          onClick={() => {
                            const label = renameDraft.trim()
                            if (label === '') return
                            setRenamingId(null)
                            void mutate('rename', { id: account.id, label })
                          }}
                        >
                          {t('accounts.save')}
                        </button>
                        <button
                          type="button"
                          className="dbq-btn dbq-btn-small"
                          onClick={() => setRenamingId(null)}
                        >
                          {t('accounts.cancel')}
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="dbq-account-label">{account.label}</span>
                        {account.active && <span className="dbq-badge">{t('accounts.active')}</span>}
                        {!account.signedIn && <span className="dbq-badge dbq-badge-warn">{t('accounts.signedOut')}</span>}
                        {account.nickname !== null && account.nickname !== account.label && (
                          <span className="dbq-account-nick">{account.nickname}</span>
                        )}
                      </>
                    )}
                  </div>
                  <div className="dbq-account-meta">
                    <span>{t('accounts.credits', {
                      value: account.quota === null || account.quota.available === null
                        ? '—'
                        : String(account.quota.available),
                    })}</span>
                    {account.quota?.plan != null && <span>{account.quota.plan}</span>}
                    {account.quota?.exhausted === true && <span className="dbq-warn">{t('accounts.exhausted')}</span>}
                  </div>
                </div>
                <div className="dbq-account-actions">
                  {!account.active && (
                    <button
                      type="button"
                      className="dbq-btn dbq-btn-small"
                      disabled={!canWrite || !account.signedIn || busy !== null}
                      onClick={() => void mutate('activate', { id: account.id })}
                    >
                      {t('accounts.switch')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="dbq-btn dbq-btn-small"
                    disabled={!canWrite || busy !== null}
                    onClick={() => {
                      setRenamingId(account.id)
                      setRenameDraft(account.label)
                    }}
                  >
                    {t('accounts.rename')}
                  </button>
                  <button
                    type="button"
                    className="dbq-btn dbq-btn-small"
                    disabled={!canWrite || busy !== null}
                    onClick={() => {
                      if (typeof window !== 'undefined' && !window.confirm(t('accounts.removeConfirm', { label: account.label }))) return
                      void mutate('remove', { id: account.id })
                    }}
                  >
                    {t('accounts.remove')}
                  </button>
                </div>
                <label className="dbq-account-pool">
                  <input
                    type="checkbox"
                    checked={account.inPool}
                    disabled={!canWrite || !account.signedIn || busy !== null}
                    onChange={(event) => onTogglePool(account, event.target.checked)}
                  />
                  <span>{t('accounts.inPool')}</span>
                </label>
              </div>
            ))}
          </div>
        )}

        <div className="dbq-actions dbq-account-toolbar">
          <label className="dbq-account-auto">
            <input
              type="checkbox"
              checked={accounts?.autoSwitch === true}
              disabled={!canWrite || accounts === undefined || busy !== null}
              onChange={(event) => onToggleAuto(event.target.checked)}
            />
            <span>{t('accounts.autoSwitch')}</span>
          </label>
          <button
            type="button"
            className="dbq-btn"
            disabled={!canWrite || busy !== null || accounts === undefined}
            onClick={() => void mutate('refresh', {})}
          >
            {busy === 'refresh' ? t('accounts.refreshing') : t('accounts.refreshAll')}
          </button>
          <button type="button" className="dbq-btn" disabled={!canWrite || busy !== null} onClick={() => void onExport()}>
            {t('accounts.export')}
          </button>
          <button
            type="button"
            className="dbq-btn"
            disabled={!canWrite || busy !== null}
            onClick={() => fileRef.current?.click()}
          >
            {busy === 'import' ? t('accounts.importing') : t('accounts.import')}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="dbq-file-input"
            onChange={(event) => void onImportFile(event.target.files?.[0])}
          />
        </div>
        <div className="dbq-note">{t('accounts.autoNote')}</div>
        {active !== undefined && (
          <div className="dbq-note">{t('accounts.current', { label: active.label })}</div>
        )}
      </div>

      <div className="dbq-section">
        <div className="dbq-section-title">
          <span>{t('activity.title')}</span>
          <span className="dbq-count">{t('activity.count', { count: activity?.length ?? 0 })}</span>
        </div>
        <div className="dbq-actions dbq-activity-toolbar">
          <label className="dbq-account-auto">
            <input
              type="checkbox"
              checked={onlyErrors}
              onChange={(event) => {
                setOnlyErrors(event.target.checked)
                void loadActivity(event.target.checked)
              }}
            />
            <span>{t('activity.onlyErrors')}</span>
          </label>
          <button type="button" className="dbq-btn dbq-btn-small" onClick={() => void loadActivity(onlyErrors)}>
            {t('activity.refresh')}
          </button>
          <button
            type="button"
            className="dbq-btn dbq-btn-small"
            disabled={!canWrite || (activity?.length ?? 0) === 0}
            onClick={() => void onClearActivity()}
          >
            {t('activity.clear')}
          </button>
        </div>
        {activityError !== null && <div className="dbq-note dbq-warn">{activityError}</div>}
        {activity === undefined ? (
          <div className="dbq-note">{t('activity.loading')}</div>
        ) : activity.length === 0 ? (
          <div className="dbq-note">{t('activity.empty')}</div>
        ) : (
          <div className="dbq-activity-list">
            {activity.map((entry) => (
              <div key={entry.id} className="dbq-activity-row">
                <span className={outcomeClass(entry.outcome)} />
                <span className="dbq-activity-time">{formatTime(entry.time)}</span>
                <div className="dbq-activity-body">
                  <div className="dbq-activity-title">
                    {entry.title}
                    {entry.source === 'auto' && <span className="dbq-badge">{t('activity.auto')}</span>}
                  </div>
                  {entry.detail !== undefined && <div className="dbq-activity-detail">{entry.detail}</div>}
                  {entry.suggestion !== undefined && <div className="dbq-activity-suggestion">{entry.suggestion}</div>}
                </div>
                {entry.accountLabel !== undefined && <span className="dbq-activity-account">{entry.accountLabel}</span>}
              </div>
            ))}
          </div>
        )}
        <div className="dbq-note">{t('activity.note')}</div>
      </div>
    </>
  )
}
