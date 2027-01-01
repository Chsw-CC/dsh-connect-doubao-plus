/**
 * Direct-channel recovery paths across DIFFERENT egresses (CodeRabbit round 21).
 *
 * A failed network retry must not make the loop give up before a still-eligible
 * page rescue (or task fallback); and image generation, being non-idempotent,
 * must never enter the silent-timeout auto-retry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'

const relay = vi.hoisted(() => ({
  available: vi.fn(() => true),
  enabled: vi.fn(() => false),
  chat: vi.fn(),
}))
vi.mock('../src/doubao-browser-relay.ts', () => ({
  browserRelayAvailable: relay.available,
  browserRelayEnabled: relay.enabled,
  browserRelayChat: relay.chat,
}))

const { DoubaoUpstreamError, streamChat } = await import('../src/doubao-upstream.ts')

const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test',
  pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, 'test-value'])),
}

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function textBlock(text: string): unknown {
  return {
    block_type: 10000,
    block_id: 'answer-1',
    parent_id: '',
    content: { text_block: { text } },
  }
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function silentResponse(): Response {
  const never = new ReadableStream<Uint8Array>({ start() { /* never enqueues */ } })
  return new Response(never, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

const ACK = frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-1' } })
const END = frame('SSE_REPLY_END', {})

const ENV_KEYS = [
  'DSH_DOUBAO_UPSTREAM',
  'DSH_DOUBAO_GATEWAY',
  'DSH_DOUBAO_BROWSER_RELAY',
  'DSH_DOUBAO_DESKTOP_BRIDGE',
  'DSH_DOUBAO_MIN_INTERVAL_MS',
  'DSH_DOUBAO_RISK_COOLDOWN_MS',
  'DSH_DOUBAO_RISK_STATE_PATH',
  'DSH_DOUBAO_FIRST_EVENT_MS',
  'DSH_DOUBAO_IDLE_MS',
]
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.DSH_DOUBAO_UPSTREAM = 'direct'
  process.env.DSH_DOUBAO_DESKTOP_BRIDGE = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_RISK_STATE_PATH = join(tmpdir(), `dsh-doubao-direct-recovery-${process.pid}.json`)
  relay.available.mockReset()
  relay.available.mockReturnValue(true)
  relay.enabled.mockReset()
  relay.enabled.mockReturnValue(false)
  relay.chat.mockReset()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  vi.unstubAllGlobals()
})

describe('direct recovery path independence', () => {
  it('reaches the page rescue after the network retry hits a risk challenge', async () => {
    process.env.DSH_DOUBAO_FIRST_EVENT_MS = '25'
    let fetchCalls = 0
    const fetchMock = vi.fn(() => {
      fetchCalls += 1
      if (fetchCalls === 1) return Promise.resolve(silentResponse())
      return Promise.resolve(sseResponse([
        frame('STREAM_ERROR', {
          error_code: 710022004,
          error_msg: 'rate limited',
          extra: { decision: { from: 'shark_admin', type: 'verify', subtype: 'slide' } },
        }),
      ]))
    })
    vi.stubGlobal('fetch', fetchMock)
    relay.chat.mockImplementation(() => Promise.resolve(sseResponse([
      ACK,
      frame('STREAM_CHUNK', textBlock('page rescue')),
      END,
    ])))
    let retries = 0
    const chunks: string[] = []
    const result = await streamChat('hi', {
      credentials,
      callbacks: {
        onText: (delta: string) => { chunks.push(delta); return true },
        onRetry: () => { retries += 1 },
      },
    })
    expect(result.text).toBe('page rescue')
    expect(chunks.join('')).toBe('page rescue')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(relay.chat).toHaveBeenCalledTimes(1)
    expect(retries).toBe(2)
  })
})

describe('image generation retry safety', () => {
  it('does not auto-retry a direct image generation after a silent timeout', async () => {
    process.env.DSH_DOUBAO_FIRST_EVENT_MS = '25'
    let fetchCalls = 0
    const fetchMock = vi.fn(() => {
      fetchCalls += 1
      return Promise.resolve(silentResponse())
    })
    vi.stubGlobal('fetch', fetchMock)
    let retries = 0
    const error = await streamChat('draw a cat', {
      credentials,
      skill: 'imageGen',
      callbacks: {
        onText: () => undefined,
        onRetry: () => { retries += 1 },
      },
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(retries).toBe(0)
    // CodeRabbit round 25: image generation is non-idempotent. A regression
    // that routed the timed-out image turn into the page rescue would call
    // relay.chat (generating the image a second time) while fetch stayed at one
    // call and retries at zero — so assert the rescue channel was untouched.
    expect(relay.chat).not.toHaveBeenCalled()
  })
})