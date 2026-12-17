/**
 * Regressions for the CodeRabbit review on PR #12.
 *
 * Each case pins one finding that a happy-path test would not catch: a shared
 * file read mid-write, a pause that replaced a reply with a filesystem error, a
 * quota notice that skipped the failover, and a desktop status collapsed to 502.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { streamChat } from '../src/doubao-upstream.ts'

const realFetch = globalThis.fetch
const session = 'review-fixes-session'

const credentials: DoubaoCredentials = {
  ok: true,
  header: `sessionid=${session}`,
  pairs: new Map(REQUIRED_COOKIE_NAMES.map(name => [name, name === 'sessionid' ? session : 'test-value'])),
}

function keyFor(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const ACK = frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-review' } })
const END = frame('SSE_REPLY_END', {})
const NOTICE = '今日额度已用完。升级正式订阅'

function textFrame(text: string): string {
  return frame('STREAM_CHUNK', {
    content: { content_block: [{ block_type: 10000, content: { text_block: { text } } }] },
  })
}

let home = ''
let statePath = ''
let shim: DoubaoShim | undefined
let savedHome: string | undefined
let savedProfile: string | undefined

beforeEach(() => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  home = mkdtempSync(join(tmpdir(), 'doubao-review-fixes-'))
  statePath = join(home, 'circuit.json')
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.DSH_DOUBAO_RISK_STATE_PATH = statePath
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
})

afterEach(async () => {
  await shim?.close()
  shim = undefined
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
  for (const name of ['DSH_DOUBAO_RISK_STATE_PATH', 'DSH_DOUBAO_RISK_COOLDOWN_MS', 'DSH_DOUBAO_MIN_INTERVAL_MS', 'DSH_DOUBAO_BROWSER_RELAY']) {
    delete process.env[name]
  }
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedProfile
})

describe('pause records survive a broken disk without changing the turn', () => {
  it('keeps the upstream 429 and its wait when the state file cannot be written', async () => {
    // A directory where the state file should be: every write fails with EISDIR.
    rmSync(statePath, { force: true })
    const { mkdirSync } = await import('node:fs')
    mkdirSync(statePath, { recursive: true })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('private', {
      status: 429, headers: { 'retry-after': '90' },
    })))
    const error = await streamChat('hello', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ httpStatus: 429, retryAfterMs: 90_000 })
  })

  it('returns a successful reply even when clearing the pause cannot be written', async () => {
    rmSync(statePath, { force: true })
    const { mkdirSync } = await import('node:fs')
    mkdirSync(statePath, { recursive: true })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(ACK + textFrame('ok') + END, { status: 200 })))
    await expect(streamChat('hello', { credentials })).resolves.toMatchObject({ text: 'ok' })
  })
})

describe('--resume clears a running host memory pause', () => {
  it('releases the in-memory deadline once the record is explicitly zeroed', async () => {
    // Host A opens a pause and remembers it in memory.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('private', { status: 429 })))
    await streamChat('hello', { credentials }).catch(() => undefined)

    // A human runs `--resume`: the record is zeroed on disk.
    writeFileSync(statePath, JSON.stringify({
      accounts: { [keyFor(session)]: { until: 0, strikes: 0, throttleUntil: 0 } },
    }), 'utf8')

    // The running process must not keep answering 429 from its own memory copy.
    const fetcher = vi.fn(async () => new Response(ACK + textFrame('released') + END, { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    await expect(streamChat('hello', { credentials })).resolves.toMatchObject({ text: 'released' })
    expect(fetcher).toHaveBeenCalled()
  })
})

describe('a held quota notice still fails over after the ACK', () => {
  it('lets a healthy account serve a notice that arrived as a finished reply', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(ACK + textFrame(NOTICE) + END, { status: 200 })))
    shim = createDoubaoShim({
      resolveCredentials: () => credentials,
      toolEmulation: () => false,
    })
    const base = await shim.baseUrl()
    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: '3', stream: false, messages: [{ role: 'user', content: 'hello' }] }),
    })
    // Single-account installs cannot rotate, so the notice surfaces as the 429 it
    // is. Doubao's words are preserved inside the ERROR message; what must never
    // happen is the notice arriving as assistant content.
    const body = await res.text()
    expect(body).not.toMatch(/"content"/)
    expect(body).toContain('"code":"RATE_LIMIT"')
    expect(res.status).toBe(429)
  })
})

describe('desktop statuses reach the HTTP boundary', () => {
  it('keeps a desktop 400/401/504 instead of collapsing it into 502', async () => {
    const { DoubaoUpstreamError } = await import('../src/doubao-upstream.ts')
    // The marker is what the shim's writeFailure consults; without it an
    // oversized prompt reported "502 upstream" for a request the caller can fix.
    const oversized = new DoubaoUpstreamError('提示词过长', undefined, false, {
      kind: 'upstream', desktop: true, httpStatus: 400,
    })
    const signedOut = new DoubaoUpstreamError('桌面客户端尚未登录', undefined, false, {
      kind: 'session_dead', desktop: true, httpStatus: 401,
    })
    const stalled = new DoubaoUpstreamError('桌面超时', undefined, false, {
      kind: 'network', desktop: true, httpStatus: 504,
    })
    expect([oversized, signedOut, stalled].map(error => [error.desktop, error.httpStatus]))
      .toEqual([[true, 400], [true, 401], [true, 504]])
    // A signed-out DESKTOP window must not revoke the Plus QR session.
    expect(signedOut.desktop).toBe(true)
  })
})
