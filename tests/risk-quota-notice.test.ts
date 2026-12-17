/**
 * Cross-checked against magpie-community/plugins packages/doubao-work:
 * a spent allowance is a 429 that rests the account, not assistant prose;
 * request identity follows the browser that signed in; throttling survives a
 * host restart instead of immediately probing the same endpoint again.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { mayBeSpentNotice, quotaResetAt, spentNotice } from '../src/doubao-quota-notice.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { classifyDoubaoFailure, describeDoubaoFailure, isRetryableFailure, quotaNoticeFailure, streamChat } from '../src/doubao-upstream.ts'
import { invalidateQuotaCache } from '../src/doubao-quota.ts'

const realFetch = globalThis.fetch
const NOW = Date.parse('2026-12-16T12:00:00+08:00')
const NO_RESET_NOTICE = '今日额度已用完。升级正式订阅'
const MONTH_NOTICE = '本月额度已用完，下个月恢复为你服务。升级到标准套餐畅享更多额度。\n升级正式订阅'

function credentialsFor(sessionId: string): DoubaoCredentials {
  return {
    ok: true,
    header: `sessionid=${sessionId}`,
    pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, name === 'sessionid' ? sessionId : 'test-value'])),
  }
}

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function textFrame(text: string): string {
  return frame('STREAM_CHUNK', {
    content: { content_block: [{ block_type: 10000, content: { text_block: { text } } }] },
  })
}

function answer(text: string): string {
  return frame('SSE_ACK', { ack_client_meta: { conversation_id: 'c1' } }) + textFrame(text) + frame('SSE_REPLY_END', {})
}

function keyFor(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
}

let home = ''
let statePath = ''
let shim: DoubaoShim | undefined
let savedHome: string | undefined
let savedProfile: string | undefined

beforeEach(() => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  home = mkdtempSync(join(tmpdir(), 'doubao-quota-notice-'))
  statePath = join(home, 'circuit.json')
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.DSH_DOUBAO_RISK_STATE_PATH = statePath
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  invalidateQuotaCache()
})

afterEach(async () => {
  await shim?.close()
  shim = undefined
  vi.unstubAllGlobals()
  invalidateQuotaCache()
  rmSync(home, { recursive: true, force: true })
  for (const name of ['DSH_DOUBAO_RISK_STATE_PATH', 'DSH_DOUBAO_RISK_COOLDOWN_MS', 'DSH_DOUBAO_MIN_INTERVAL_MS', 'DSH_DOUBAO_BROWSER_RELAY']) {
    delete process.env[name]
  }
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedProfile
})

function stubChat(responseBody: string): { chatCalls: () => number } {
  let calls = 0
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input)
    if (url.includes('/quota/summary/')) {
      return Response.json({ data: { window_limit_section: { usage_exhausted: false } } })
    }
    if (url.includes('/chat/completion')) {
      calls += 1
      return new Response(responseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error(`unexpected upstream URL: ${url}`)
  }))
  return { chatCalls: () => calls }
}

async function turn(base: string, token: string, stream: boolean, text = 'hello'): Promise<Response> {
  return realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: '3', stream, messages: [{ role: 'user', content: text }] }),
  })
}

describe('spent-allowance notice parser', () => {
  it('recognises the exact monthly notice and computes Beijing reset time', () => {
    const notice = spentNotice(MONTH_NOTICE, NOW)
    expect(notice).toMatchObject({
      when: '下个月',
      resetsAt: Date.parse('2027-01-01T00:00:00+08:00'),
    })
    expect(notice?.words).toContain('额度已用完')
    expect(quotaResetAt('下个月', Date.parse('2026-12-31T23:30:00+08:00')))
      .toBe(Date.parse('2027-01-01T00:00:00+08:00'))
    expect(quotaResetAt('明天', Date.parse('2026-12-31T23:30:00+08:00')))
      .toBe(Date.parse('2027-01-01T00:00:00+08:00'))
    expect(quotaResetAt('下周', Date.parse('2026-12-20T12:00:00+08:00')))
      .toBe(Date.parse('2026-12-21T00:00:00+08:00'))
  })

  it('recognises a notice without a reset phrase and keeps its minimum pause', () => {
    expect(spentNotice(NO_RESET_NOTICE, NOW)).toMatchObject({ when: '', words: NO_RESET_NOTICE })
    expect(spentNotice(NO_RESET_NOTICE, NOW)?.resetsAt).toBeUndefined()
    expect(quotaNoticeFailure(NO_RESET_NOTICE, NOW)).toMatchObject({
      kindHint: 'quota_exhausted',
      retryAfterMs: 60_000,
    })
  })

  it('does not turn answers that merely mention or quote quota into an error', () => {
    expect(spentNotice('本月额度已用完，但我想聊聊下个月的计划。', NOW)).toBeUndefined()
    expect(spentNotice('这里说明一下：今日额度已用完。升级正式订阅', NOW)).toBeUndefined()
    expect(spentNotice(`今日额度已用完。升级正式订阅${'说明'.repeat(90)}`, NOW)).toBeUndefined()
    expect(quotaNoticeFailure('普通回答', NOW)).toBeUndefined()
  })

  it('holds only prefixes that can still become the notice', () => {
    expect(mayBeSpentNotice('')).toBe(true)
    expect(mayBeSpentNotice('本月')).toBe(true)
    expect(mayBeSpentNotice('今日额度已用完')).toBe(true)
    expect(mayBeSpentNotice('今天天气不错')).toBe(false)
    expect(mayBeSpentNotice(`本月额度已用完${'说明'.repeat(90)}`)).toBe(false)
  })

  it('maps the notice to a non-retryable quota failure with the stated wait', () => {
    const error = quotaNoticeFailure(MONTH_NOTICE, NOW)
    expect(error).toBeDefined()
    expect(classifyDoubaoFailure(error!)).toBe('quota_exhausted')
    expect(isRetryableFailure(error)).toBe(false)
    expect(error?.retryAfterMs).toBe(Date.parse('2027-01-01T00:00:00+08:00') - NOW)
  })
})

describe('shim treats a plain-text notice as quota, never as an answer', () => {
  it('holds streamed notice text, returns a 429 frame, and does not probe again', async () => {
    const credentials = credentialsFor('notice-stream')
    const upstream = stubChat(answer(NO_RESET_NOTICE))
    shim = createDoubaoShim({ resolveCredentials: () => credentials })
    const base = await shim.baseUrl()
    const first = await turn(base, shim.token(), true)
    expect(first.status).toBe(200)
    const firstBody = await first.text()
    // The notice may appear only in the error message, never as a content delta.
    expect(firstBody).not.toMatch(/"delta":\{"content":/)
    expect(firstBody).toContain('"code":"RATE_LIMIT"')
    expect(firstBody).toContain('"retry_after_ms":60000')
    expect(upstream.chatCalls()).toBe(1)

    const second = await turn(base, shim.token(), true)
    const secondBody = await second.text()
    expect(secondBody).not.toMatch(/"delta":\{"content":/)
    expect(secondBody).toContain('该账号的豆包额度已用尽')
    expect(upstream.chatCalls()).toBe(1)
  })

  it('returns HTTP 429 for a non-streamed notice and records the account pause', async () => {
    const credentials = credentialsFor('notice-nonstream')
    const upstream = stubChat(answer(NO_RESET_NOTICE))
    shim = createDoubaoShim({ resolveCredentials: () => credentials })
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token(), false)
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    const body = await res.json() as { error: Record<string, unknown> }
    expect(body.error).toMatchObject({ code: 'RATE_LIMIT', retryable: false, retry_after_ms: 60_000 })
    expect(body.error.message).toContain('今日额度已用完')
    expect(upstream.chatCalls()).toBe(1)
  })

  it('releases a short ordinary answer that only shares the notice opening', async () => {
    const credentials = credentialsFor('notice-prose')
    const prose = '本月额度已用完了吗？还没有，我再确认一下。'
    const upstream = stubChat(answer(prose))
    shim = createDoubaoShim({ resolveCredentials: () => credentials })
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token(), true)
    const body = await res.text()
    expect(body).toContain(prose)
    expect(body).toContain('"finish_reason":"stop"')
    expect(body).not.toContain('"error"')
    expect(upstream.chatCalls()).toBe(1)
  })

  it('holds the notice even after reasoning was streamed', async () => {
    const credentials = credentialsFor('notice-thinking')
    const body = frame('SSE_ACK', { ack_client_meta: { conversation_id: 'c1' } })
      + frame('STREAM_CHUNK', { content: { content_block: [{ block_type: 10040, block_id: 'think-1' }] } })
      + frame('STREAM_CHUNK', {
        content: { content_block: [{ block_type: 10000, block_id: 'think-2', parent_id: 'think-1', content: { text_block: { text: '先检查额度。' } } }] },
      })
      + textFrame(NO_RESET_NOTICE)
      + frame('SSE_REPLY_END', {})
    stubChat(body)
    shim = createDoubaoShim({ resolveCredentials: () => credentials })
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token(), true)
    const text = await res.text()
    expect(text).toContain('先检查额度。')
    expect(text).not.toMatch(/"delta":\{"content":/)
    expect(text).toContain(NO_RESET_NOTICE)
    expect(text).toContain('"code":"RATE_LIMIT"')
  })
})

describe('per-account throttle survives host restart', () => {
  it('honours a persisted quota pause without touching the network', async () => {
    const credentials = credentialsFor('restart-quota')
    writeFileSync(statePath, JSON.stringify({
      accounts: { [keyFor('restart-quota')]: { throttleUntil: Date.now() + 60_000, throttleKind: 'quota_exhausted' } },
    }), 'utf8')
    const fetcher = vi.fn(async () => new Response(answer('ok')))
    vi.stubGlobal('fetch', fetcher)
    const error = await streamChat('hello', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kindHint: 'quota_exhausted', local: true })
    expect((error as { retryAfterMs?: number }).retryAfterMs).toBeGreaterThan(0)
    expect(describeDoubaoFailure(error)).toContain('--resume')
    expect(describeDoubaoFailure(error)).not.toContain('--verify')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('records an HTTP 429 pause under the affected account only', async () => {
    const credentials = credentialsFor('persist-http-429')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('private-body', {
      status: 429,
      headers: { 'retry-after': '120' },
    })))
    const error = await streamChat('hello', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ httpStatus: 429, retryAfterMs: 120_000 })
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      accounts?: Record<string, { throttleUntil?: number; throttleKind?: string }>
    }
    expect(state.accounts?.[keyFor('persist-http-429')]).toMatchObject({ throttleKind: 'throttled' })
    expect(state.accounts?.[keyFor('persist-http-429')]?.throttleUntil).toBeGreaterThan(Date.now() + 100_000)
  })

  it('lets an expired pause through and clears it only after success', async () => {
    const credentials = credentialsFor('expired-pause')
    writeFileSync(statePath, JSON.stringify({
      accounts: { [keyFor('expired-pause')]: { throttleUntil: Date.now() - 1_000, throttleKind: 'throttled' } },
    }), 'utf8')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(answer('ok'), { status: 200 })))
    await expect(streamChat('hello', { credentials })).resolves.toMatchObject({ text: 'ok' })
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      accounts?: Record<string, { throttleUntil?: number }>
    }
    // An EXPLICIT zero, not a missing field: a running host must be able to tell
    // "a successful turn / --resume cleared this" from "the write never landed".
    expect(state.accounts?.[keyFor('expired-pause')]?.throttleUntil).toBe(0)
  })
})
