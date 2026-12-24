/**
 * Unit tests for the CLI session governance module (doubao-cli-tidy.ts).
 * Pure decision-logic coverage with an injected fake runner — no real CLI,
 * no Doubao account, nothing renamed or deleted on this machine.
 */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_SESSION_PREFIX,
  parseCliSessionList,
  planTidy,
  tidyCliSessions,
  type CliRunner,
} from '../src/doubao-cli-tidy.ts'

const WORKSPACE = 'C:\\Users\\u\\.dsh\\profiles\\desktop'
const NOW = Date.parse('2026-12-24T20:00:00+08:00')

/** One `doubao --list --json` result line holding ALL given sessions. */
function sessionsLine(sessions: Array<[id: string, title: string, cwd: string, daysAgo: number]>): string {
  const rows = sessions.map(([id, title, cwd, daysAgo]) => ({
    session_id: id,
    title,
    updated_at: Number.isFinite(daysAgo) ? new Date(NOW - daysAgo * 86_400_000).toISOString() : '',
    cwd,
  }))
  // JSON.stringify escapes the Windows paths exactly like the real CLI output;
  // interpolating raw paths would emit invalid \U sequences.
  const inner = JSON.stringify({ type: 'session_list', count: rows.length, sessions: rows })
  return `{"type":"result","subtype":"success","is_error":false,"result":${inner}}`
}

const logLine = '[cli-chat] {"level":"info","eventName":"cli_task_started"}'

function fakeRunner(responses: Array<{ match: (args: string[]) => boolean; stdout: string; code?: number }>): CliRunner {
  return (exe, args) => {
    void exe
    for (const r of responses) {
      if (r.match(args)) return { stdout: r.stdout, code: r.code ?? 0 }
    }
    return { stdout: '', code: 1 }
  }
}

describe('parseCliSessionList', () => {
  it('extracts sessions from the result line, skipping [cli-chat] log lines', () => {
    const raw = [logLine, sessionsLine([['111', '标题', WORKSPACE, 0]]), logLine].join('\n')
    const rows = parseCliSessionList(raw)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.sessionId).toBe('111')
    expect(rows[0]?.title).toBe('标题')
    expect(rows[0]?.cwd).toBe(WORKSPACE)
    expect(rows[0]?.updatedAtMs).toBeGreaterThan(0)
  })

  it('returns an empty list when no result line exists', () => {
    expect(parseCliSessionList(logLine + '\nnot json')).toEqual([])
  })
})

describe('planTidy', () => {
  it('renames unprefixed workspace sessions with the plugin prefix', () => {
    const plan = planTidy(sessionsLine([['a1', '修复登录', WORKSPACE, 0]]), { workspace: WORKSPACE }, NOW)
    expect(plan.rename).toEqual([{ sessionId: 'a1', from: '修复登录', to: `${DEFAULT_SESSION_PREFIX} · 修复登录` }])
    expect(plan.delete).toEqual([])
  })

  it('ignores sessions from other workspaces', () => {
    const plan = planTidy(sessionsLine([['a1', '别的目录', 'C:\\other', 0]]), { workspace: WORKSPACE }, NOW)
    expect(plan.rename).toEqual([])
    expect(plan.delete).toEqual([])
  })

  it('skips already-prefixed sessions (idempotent)', () => {
    const plan = planTidy(sessionsLine([['a1', `${DEFAULT_SESSION_PREFIX} · 修复登录`, WORKSPACE, 0]]), { workspace: WORKSPACE }, NOW)
    expect(plan.rename).toEqual([])
  })

  it('plans deletion only for workspace sessions older than the cutoff', () => {
    const raw = sessionsLine([
      ['old', '老会话', WORKSPACE, 10],
      ['new', '新会话', WORKSPACE, 0],
      ['oldOther', '别目录老会话', 'C:\\other', 10],
    ])
    const plan = planTidy(raw, { workspace: WORKSPACE, deleteOlderDays: 7 }, NOW)
    expect(plan.delete.map((d) => d.sessionId)).toEqual(['old'])
    expect(plan.rename.map((r) => r.sessionId)).toEqual(['new'])
  })

  it('treats a session with an unparseable timestamp as infinitely old for deletion', () => {
    const raw = sessionsLine([['x', 't', WORKSPACE, Number.NaN]])
    const plan = planTidy(raw, { workspace: WORKSPACE, deleteOlderDays: 1 }, NOW)
    expect(plan.delete).toHaveLength(1)
  })
})

describe('tidyCliSessions with a fake runner', () => {
  it('renames via the CLI and reports counts', () => {
    const list = sessionsLine([['a1', '修复登录', WORKSPACE, 0]])
    const renamed: string[][] = []
    const runner: CliRunner = (exe, args) => {
      void exe
      if (args[0] === '--list') return { stdout: list, code: 0 }
      renamed.push(args)
      return { stdout: '', code: 0 }
    }
    const summary = tidyCliSessions({ workspace: WORKSPACE, run: runner })
    expect(summary.matched).toBe(1)
    expect(summary.renamed).toEqual(['a1'])
    expect(renamed[0]?.[0]).toBe('rename')
    expect(renamed[0]?.[2]).toBe(`${DEFAULT_SESSION_PREFIX} · 修复登录`)
  })

  it('collects per-session errors without stopping the rest', () => {
    const list = sessionsLine([
      ['bad', '会话一', WORKSPACE, 0],
      ['good', '会话二', WORKSPACE, 0],
    ])
    const runner: CliRunner = (exe, args) => {
      void exe
      if (args[0] === '--list') return { stdout: list, code: 0 }
      if (args[1] === 'bad') return { stdout: '', code: 3 }
      return { stdout: '', code: 0 }
    }
    const summary = tidyCliSessions({ workspace: WORKSPACE, run: runner })
    expect(summary.renamed).toEqual(['good'])
    expect(summary.errors).toEqual([{ sessionId: 'bad', error: 'rename 退出码 3' }])
  })

  it('dry run changes nothing', () => {
    const list = sessionsLine([['a1', '修复登录', WORKSPACE, 0]])
    let cliCalls = 0
    const runner: CliRunner = (exe, args) => {
      void exe
      if (args[0] !== '--list') cliCalls += 1
      return { stdout: args[0] === '--list' ? list : '', code: 0 }
    }
    const summary = tidyCliSessions({ workspace: WORKSPACE, dryRun: true, run: runner })
    expect(summary.renamed).toEqual(['a1'])
    expect(cliCalls).toBe(0)
  })
})

