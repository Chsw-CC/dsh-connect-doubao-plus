/**
 * Session governance for the plugin's Doubao CLI sessions.
 *
 * The ACP chat transport creates real Doubao conversations (the CLI syncs
 * them cross-device), so the plugin's turns land in the user's Doubao sidebar.
 * The CLI cannot hide or archive conversations, but it CAN rename and delete
 * them — and `doubao --list --json` reports each session's `cwd`, which is how
 * plugin-created sessions are recognized (the plugin always runs its ACP turns
 * with a fixed workspace dir).
 *
 * This module implements the pragmatic governance the CLI supports:
 *   - `tidyCliSessions` — rename every unprefixed plugin session to
 *     `<prefix> · <title>` so they are identifiable/groupable in Doubao, and
 *     optionally delete plugin sessions older than N days.
 *
 * Renaming is idempotent (already-prefixed titles are skipped); deletion only
 * touches sessions whose cwd matches the workspace AND whose updated_at is
 * older than the cutoff. Errors are collected per session, never thrown.
 *
 * @module dsh-connect-doubao-plus/cli-tidy
 */
import { execFileSync } from 'node:child_process'
import { findCli } from './doubao-acp.ts'

export const DEFAULT_SESSION_PREFIX = 'dsh-connect-doubao-plus'

export interface CliSessionRow {
  sessionId: string
  title: string
  /** Epoch ms, parsed from the CLI's ISO timestamp with offset. */
  updatedAtMs: number
  cwd: string
}

export interface TidySummary {
  /** Sessions recognized as the plugin's (cwd match). */
  matched: number
  renamed: string[]
  deleted: string[]
  skipped: number
  errors: Array<{ sessionId: string; error: string }>
}

/** Injectable CLI runner (tests substitute a fake). */
export type CliRunner = (exe: string, args: string[]) => { stdout: string; code: number }

function defaultRunner(exe: string, args: string[]): { stdout: string; code: number } {
  try {
    const stdout = execFileSync(exe, args, { encoding: 'utf8', timeout: 120_000, windowsHide: true })
    return { stdout, code: 0 }
  } catch (error) {
    const err = error as { status?: number; stdout?: string; message?: string }
    return { stdout: err.stdout ?? '', code: typeof err.status === 'number' ? err.status : 1 }
  }
}

/**
 * Parse `doubao --list --json` output. The CLI interleaves `[cli-chat]` log
 * lines with the JSON result on stdout; the result line is the one holding
 * `"type":"result"`.
 */
export function parseCliSessionList(raw: string): CliSessionRow[] {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || !trimmed.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const record = parsed as {
      type?: string
      result?: { type?: string; sessions?: Array<{ session_id?: unknown; title?: unknown; updated_at?: unknown; cwd?: unknown }> }
    }
    if (record.type !== 'result' || record.result?.type !== 'session_list') continue
    const sessions = Array.isArray(record.result.sessions) ? record.result.sessions : []
    const rows: CliSessionRow[] = []
    for (const s of sessions) {
      if (typeof s.session_id !== 'string' || s.session_id === '') continue
      const iso = typeof s.updated_at === 'string' ? s.updated_at : ''
      const ms = Date.parse(iso)
      rows.push({
        sessionId: s.session_id,
        title: typeof s.title === 'string' ? s.title : '',
        updatedAtMs: Number.isFinite(ms) ? ms : 0,
        cwd: typeof s.cwd === 'string' ? s.cwd : '',
      })
    }
    return rows
  }
  return []
}

function runCli(exe: string, runner: CliRunner, args: string[]): { stdout: string; code: number } {
  return runner(exe, args)
}

export interface TidyOptions {
  /** Workspace dir the plugin's ACP turns run in — sessions are matched by cwd. */
  workspace: string
  /** CLI executable; defaults to findCli(). */
  exe?: string
  /** Rename prefix; defaults to `dsh-connect-doubao-plus`. */
  prefix?: string
  /** When set, plugin sessions older than this many days are deleted. */
  deleteOlderDays?: number
  /** Dry run: report what would change without renaming/deleting. */
  dryRun?: boolean
  /** Injectable runner for tests. */
  run?: CliRunner
}

export interface TidyPlan {
  rename: Array<{ sessionId: string; from: string; to: string }>
  delete: Array<{ sessionId: string; title: string; ageDays: number }>
}

/** Decide what the tidy would do, without executing. */
export function planTidy(rawList: string, options: TidyOptions, now = Date.now()): TidyPlan {
  const rows = parseCliSessionList(rawList)
  const workspace = options.workspace.replace(/[\\/]+$/, '')
  const prefix = options.prefix ?? DEFAULT_SESSION_PREFIX
  const plan: TidyPlan = { rename: [], delete: [] }
  for (const row of rows) {
    if (row.cwd.replace(/[\\/]+$/, '') !== workspace) continue
    if (options.deleteOlderDays !== undefined) {
      const ageDays = row.updatedAtMs > 0 ? (now - row.updatedAtMs) / 86_400_000 : Number.POSITIVE_INFINITY
      if (ageDays > options.deleteOlderDays) {
        plan.delete.push({ sessionId: row.sessionId, title: row.title, ageDays: Math.floor(ageDays) })
        continue
      }
    }
    if (row.title.startsWith(`${prefix} · `)) continue
    const trimmedTitle = row.title === '' ? '（无标题）' : row.title
    plan.rename.push({ sessionId: row.sessionId, from: row.title, to: `${prefix} · ${trimmedTitle}` })
  }
  return plan
}

/**
 * Execute the tidy: list → plan → rename unprefixed plugin sessions → delete
 * expired ones. Renames and deletions are independent; an error on one session
 * is recorded and the rest continue.
 */
export function tidyCliSessions(options: TidyOptions): TidySummary {
  // When a runner is injected (tests / CI without Doubao CLI installed), the
  // executable path is only an opaque first argument to that runner — do not
  // require a real CLI on the host.
  const exe = options.exe ?? (options.run !== undefined ? 'doubao' : findCliOrThrow())
  const runner = options.run ?? defaultRunner
  const summary: TidySummary = { matched: 0, renamed: [], deleted: [], skipped: 0, errors: [] }
  const listed = runCli(exe, runner, ['--list', '--json', '--all'])
  const rows = parseCliSessionList(listed.stdout)
  const workspace = options.workspace.replace(/[\\/]+$/, '')
  const prefix = options.prefix ?? DEFAULT_SESSION_PREFIX
  for (const row of rows) {
    if (row.cwd.replace(/[\\/]+$/, '') !== workspace) continue
    summary.matched += 1
  }
  if (options.dryRun === true) {
    const plan = planTidy(listed.stdout, options)
    summary.renamed = plan.rename.map((entry) => entry.sessionId)
    summary.deleted = plan.delete.map((entry) => entry.sessionId)
    summary.skipped = summary.matched - summary.renamed.length - summary.deleted.length
    return summary
  }
  const plan = planTidy(listed.stdout, options)
  for (const entry of plan.rename) {
    const run = runCli(exe, runner, ['rename', entry.sessionId, entry.to])
    if (run.code === 0) summary.renamed.push(entry.sessionId)
    else summary.errors.push({ sessionId: entry.sessionId, error: `rename 退出码 ${run.code}` })
  }
  if (options.deleteOlderDays !== undefined) {
    for (const entry of plan.delete) {
      const run = runCli(exe, runner, ['delete', entry.sessionId, '--yes'])
      if (run.code === 0) summary.deleted.push(entry.sessionId)
      else summary.errors.push({ sessionId: entry.sessionId, error: `delete 退出码 ${run.code}` })
    }
  }
  summary.skipped = summary.matched - summary.renamed.length - summary.deleted.length - summary.errors.length
  return summary
}

function findCliOrThrow(): string {
  const exe = findCli()
  if (exe === undefined) {
    throw new Error('未找到豆包 CLI；请先安装（面板的「安装 CLI」按钮或 npm i -g @bytedance/doubao-cli）。')
  }
  return exe
}
