import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { describeDoubaoFailure, streamChat } from '../src/doubao-upstream.ts'

const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test',
  pairs: new Map(REQUIRED_COOKIE_NAMES.map(name => [name, 'test-value'])),
}

/** Must match `accountCircuitKey` in doubao-upstream.ts. */
const circuitKeyOf = (sessionId: string): string =>
  createHash('sha256').update(sessionId).digest('hex').slice(0, 16)

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const END = frame('SSE_REPLY_END', {})
const ACK = frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-1' } })
const CHUNK = frame('STREAM_CHUNK', {
  content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'ok' } } }] },
})

function successResponse(): Response {
  return new Response(ACK + CHUNK + END, { status: 200 })
}

let directory = ''
let statePath = ''

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'doubao-risk-controls-'))
  statePath = join(directory, 'circuit.json')
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  process.env.DSH_DOUBAO_RISK_STATE_PATH = statePath
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
})

afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(directory, { recursive: true, force: true })
  delete process.env.DSH_DOUBAO_BROWSER_RELAY
  delete process.env.DSH_DOUBAO_RISK_STATE_PATH
  delete process.env.DSH_DOUBAO_RISK_COOLDOWN_MS
  delete process.env.DSH_DOUBAO_MIN_INTERVAL_MS
})

describe('direct-Node request controls', () => {
  it('serializes calls and waits a conservative interval between them', async () => {
    process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '25'
    const times: number[] = []
    vi.stubGlobal('fetch', vi.fn(async () => {
      times.push(Date.now())
      return successResponse()
    }))
    const [a, b] = await Promise.all([
      streamChat('first', { credentials }),
      streamChat('second', { credentials }),
    ])
    expect(a.text).toBe('ok')
    expect(b.text).toBe('ok')
    expect(times).toHaveLength(2)
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(15)
  })

  it('opens a persistent circuit after 710022004 and blocks the next upstream call', async () => {
    process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '10000'
    const fetchMock = vi.fn(async () => new Response(
      frame('STREAM_ERROR', { error_code: 710022004, error_msg: 'rate limit', extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'slide' } } }),
      { status: 200 },
    ))
    vi.stubGlobal('fetch', fetchMock)
    await expect(streamChat('first', { credentials })).rejects.toMatchObject({ code: 710022004 })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // The next request is rejected locally; it must not reach fetch again.
    await expect(streamChat('second', { credentials })).rejects.toMatchObject({
      code: 710022004,
      message: expect.stringContaining('没有向上游发送请求'),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Simulate expiry, then a healthy turn is allowed and clears the circuit.
    // The record is account-scoped, so it is keyed like the breaker writes it.
    // Far enough in the past to beat the 5 s state mirror; `-1` would still read
    // the cached OPEN record and block the turn.
    writeFileSync(statePath, JSON.stringify({ accounts: { [circuitKeyOf('test-value')]: { until: Date.now() - 10_000 } } }), 'utf8')
    vi.stubGlobal('fetch', vi.fn(async () => successResponse()))
    const result = await streamChat('third', { credentials })
    expect(result.text).toBe('ok')
  })

  it('still honours a LEGACY global circuit record from an older install', async () => {
    // Upgrading must not silently forget a cooldown the previous version opened.
    writeFileSync(statePath, JSON.stringify({ until: Date.now() + 60_000, strikes: 2 }), 'utf8')
    const fetchMock = vi.fn(async () => successResponse())
    vi.stubGlobal('fetch', fetchMock)
    await expect(streamChat('hi', { credentials })).rejects.toMatchObject({
      code: 710022004,
      message: expect.stringContaining('没有向上游发送请求'),
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('records a cooldown against the account, not the whole install', async () => {
    process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '10000'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      frame('STREAM_ERROR', { error_code: 710022004, error_msg: 'rate limit', extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'slide' } } }),
      { status: 200 },
    )))
    await expect(streamChat('first', { credentials })).rejects.toMatchObject({ code: 710022004 })
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      accounts?: Record<string, { until?: number; strikes?: number }>
      until?: number
    }
    const entry = state.accounts?.[circuitKeyOf('test-value')]
    expect(entry?.strikes).toBe(1)
    expect(entry?.until).toBeGreaterThan(Date.now())
    // The scoped record is what stops one account's slider from cooling the rest.
    expect(state.until).toBeUndefined()
  })
})
describe('710022004 has two shapes and they need different advice', () => {
  const slider = frame('STREAM_ERROR', {
    error_code: 710022004,
    error_msg: 'rate limit',
    extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'slide' } },
  })
  const bare = frame('STREAM_ERROR', { error_code: 710022004, error_msg: 'rate limit' })

  it('sends a GRADED slider to human verification', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(slider, { status: 200 })))
    const error = await streamChat('hi', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 710022004, rateLimited: true })
    // The one thing that helps here is a human clearing the challenge.
    expect(describeDoubaoFailure(error)).toContain('滑块')
    expect(describeDoubaoFailure(error)).toContain('--verify')
  })

  it('does NOT send a bare throttle to the slider', async () => {
    // Measured 2026-12-08: a nearly-spent quota answers 710022004 with no
    // decision block. Advising a CAPTCHA here is a dead end -- the server never
    // asked for one, and retrying into it is what makes a challenge stricter.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bare, { status: 200 })))
    const error = await streamChat('hi', { credentials }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 710022004, rateLimited: false })
    const text = describeDoubaoFailure(error)
    expect(text).toContain('上游限流')
    expect(text).not.toContain('--verify')
  })
})
