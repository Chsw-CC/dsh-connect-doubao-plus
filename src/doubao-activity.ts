/**
 * Local activity log for the Doubao plugin.
 *
 * The card has always been able to say what the CURRENT state is; it had no
 * way to say what HAPPENED. When a check-in silently failed, an account was
 * switched by the pool, or an import rejected one of five sessions, the only
 * evidence was a transient toast that vanished on the next poll.
 *
 * Design constraints, deliberately the same ones `dsh-doubao-dock` uses:
 *
 *  - **Metadata only.** No cookie, no header, no prompt, no reply text. The
 *    log is safe to copy into an issue without leaking a session.
 *  - **Bounded twice.** At most {@link MAX_ENTRIES} rows and
 *    {@link MAX_BYTES} of UTF-8, whichever bites first. A log that can grow
 *    without limit eventually fills the same disk it is meant to diagnose.
 *  - **Never throws.** A failed append is swallowed: diagnostics must not be
 *    able to break the feature they observe.
 *
 * @module dsh-connect-doubao-plus/activity
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homeDir } from './doubao-profile.ts'

export type ActivityCategory = 'account' | 'checkin' | 'quota' | 'model' | 'connection'
export type ActivityOutcome = 'success' | 'error' | 'partial' | 'info'
export type ActivitySource = 'manual' | 'auto'

export interface ActivityEntry {
  id: string
  time: number
  category: ActivityCategory
  outcome: ActivityOutcome
  source: ActivitySource
  title: string
  detail?: string | undefined
  accountId?: string | undefined
  accountLabel?: string | undefined
  errorCode?: string | undefined
  suggestion?: string | undefined
  durationMs?: number | undefined
}

/** One row as the card receives it — same fields, allow-listed by construction. */
export type ActivityView = ActivityEntry

const MAX_ENTRIES = 200
const MAX_BYTES = 1024 * 1024
const MAX_TITLE = 160
const MAX_DETAIL = 500
const MAX_LABEL = 80
const MAX_CODE = 80
const MAX_SUGGESTION = 500

let entries: ActivityEntry[] | undefined
let loadError: string | undefined

function activityPath(): string {
  return join(homeDir(), '.dsh', 'doubao-activity.json')
}

/** Strip control characters and clamp to a byte budget a card can render. */
function clean(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const stripped = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (stripped === '') return undefined
  return stripped.length > limit ? `${stripped.slice(0, limit - 1)}…` : stripped
}

function byteLength(entry: ActivityEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), 'utf8')
}

function load(): ActivityEntry[] {
  if (entries !== undefined) return entries
  loadError = undefined
  try {
    const raw = readFileSync(activityPath(), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown }
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error('unsupported activity file')
    }
    entries = parsed.entries
      .filter((entry): entry is ActivityEntry =>
        typeof entry === 'object' && entry !== null &&
        typeof (entry as ActivityEntry).id === 'string' &&
        typeof (entry as ActivityEntry).time === 'number' &&
        typeof (entry as ActivityEntry).title === 'string')
      .slice(0, MAX_ENTRIES)
    return entries
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') loadError = (error as Error).message
    entries = []
    return entries
  }
}

function persist(): void {
  const current = entries ?? []
  try {
    mkdirSync(join(homeDir(), '.dsh'), { recursive: true, mode: 0o700 })
    const payload = JSON.stringify({ version: 1, entries: current })
    const temp = `${activityPath()}.${process.pid}.tmp`
    writeFileSync(temp, payload, { mode: 0o600 })
    renameSync(temp, activityPath())
  } catch {
    // Diagnostics are best-effort by contract. The in-memory rows stay.
  }
}

/** Append one row. Never throws; returns the stored entry for tests. */
export function recordActivity(input: {
  category: ActivityCategory
  outcome: ActivityOutcome
  title: string
  source?: ActivitySource | undefined
  detail?: string | undefined
  accountId?: string | undefined
  accountLabel?: string | undefined
  errorCode?: string | undefined
  suggestion?: string | undefined
  durationMs?: number | undefined
}): ActivityEntry {
  const detail = clean(input.detail, MAX_DETAIL)
  const accountId = clean(input.accountId, MAX_LABEL)
  const accountLabel = clean(input.accountLabel, MAX_LABEL)
  const errorCode = clean(input.errorCode, MAX_CODE)
  const suggestion = clean(input.suggestion, MAX_SUGGESTION)
  const entry: ActivityEntry = {
    id: randomUUID(),
    time: Date.now(),
    category: input.category,
    outcome: input.outcome,
    source: input.source ?? 'manual',
    title: clean(input.title, MAX_TITLE) ?? '未命名事件',
    ...(detail === undefined ? {} : { detail }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(accountLabel === undefined ? {} : { accountLabel }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(suggestion === undefined ? {} : { suggestion }),
    ...(typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? { durationMs: Math.max(0, Math.round(input.durationMs)) }
      : {}),
  }

  const current = load()
  current.unshift(entry)
  while (current.length > MAX_ENTRIES) current.pop()
  // Byte budget: stop dropping only once the serialized log fits. Dropping the
  // oldest row is the right trade — the newest failure is the one being chased.
  let bytes = current.reduce((sum, row) => sum + byteLength(row), 0)
  while (current.length > 1 && bytes > MAX_BYTES) {
    const dropped = current.pop()
    if (dropped !== undefined) bytes -= byteLength(dropped)
  }
  persist()
  return entry
}

/** Newest first. `onlyErrors` keeps `error` and `partial` rows. */
export function listActivities(options: { limit?: number; onlyErrors?: boolean } = {}): ActivityEntry[] {
  const limit = Math.min(MAX_ENTRIES, Math.max(1, Math.round(options.limit ?? 50)))
  const rows = load()
  const filtered = options.onlyErrors === true
    ? rows.filter((entry) => entry.outcome === 'error' || entry.outcome === 'partial')
    : rows
  return filtered.slice(0, limit).map((entry) => ({ ...entry }))
}

export function clearActivities(): void {
  entries = []
  persist()
}

export function activityLoadError(): string | undefined {
  return loadError
}

/** Test hook: forget the in-memory copy after a temp HOME swap. */
export function resetActivityCache(): void {
  entries = undefined
  loadError = undefined
}

/** True when the activity file exists (used by diagnostics only). */
export function hasActivityFile(): boolean {
  return existsSync(activityPath())
}
