/**
 * How a stream ENDS, and what a failure is allowed to claim about itself.
 *
 * Two regressions are pinned here, both of which failed silently:
 *
 *  - A stream that closed without `SSE_REPLY_END` was treated as a complete
 *    answer. The half-received text was returned and the shim wrote
 *    `finish_reason: "stop"` + `[DONE]`, so a truncated reply looked exactly
 *    like a finished one.
 *  - Every unrecognised failure was classified `network`, i.e. "check your
 *    connection", and the shim gave it the retryable code `TIMEOUT`. An HTTP
 *    400 or an internal bug therefore burned the host's whole retry budget
 *    before failing with the wrong advice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import {
  classifyDoubaoFailure,
  DoubaoUpstreamError,
  isRetryableFailure,
  streamChat,
} from '../src/doubao-upstream.ts'
import { MAX_STREAM_PARSE_BYTES } from '../src/doubao-stream.ts'
import { errorCodeFor } from '../src/doubao-shim.ts'

const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test',
  pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, 'test-value'])),
}

/** One ByteDance frame: `id:` / `event:` / `data:` then a blank line. */
function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function textBlock(text: string, options: { blockId?: string; parentId?: string; blockType?: number } = {}): unknown {
  return {
    block_type: options.blockType ?? 10000,
    block_id: options.blockId ?? 'answer-1',
    parent_id: options.parentId ?? '',
    content: { text_block: { text } },
  }
}

/** A 200 SSE response whose body is exactly these chunks. */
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

const ACK = frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-1' } })
const END = frame('SSE_REPLY_END', {})

function stubFetch(make: () => Response | Promise<Response>) {
  const mock = vi.fn(make)
  vi.stubGlobal('fetch', mock)
  // Returned so a "must not retry" test can assert the request went out exactly
  // once (CodeRabbit round 25): without the count, a retry regression would
  // produce the same final error on attempt two and still pass.
  return mock
}

beforeEach(() => {
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  // The desktop bridge is a real switch read from `~/.dsh` at request time. On a
  // developer machine where it is ON, these direct-path tests silently launched
  // the desktop client and timed out instead of exercising the stream. Pin it
  // off: this file tests the DIRECT channel, and a test must not depend on the
  // state of the machine it runs on.
  process.env.DSH_DOUBAO_DESKTOP_BRIDGE = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_RISK_STATE_PATH = join(tmpdir(), 'dsh-doubao-upstream-terminal-no-risk.json')
})

afterEach(() => {
  delete process.env.DSH_DOUBAO_DESKTOP_BRIDGE
  delete process.env.DSH_DOUBAO_BROWSER_RELAY
  delete process.env.DSH_DOUBAO_MIN_INTERVAL_MS
  delete process.env.DSH_DOUBAO_RISK_COOLDOWN_MS
  delete process.env.DSH_DOUBAO_RISK_STATE_PATH
  delete process.env.DSH_DOUBAO_IDLE_MS
  vi.unstubAllGlobals()
})

describe('terminal verdict', () => {
  it('resolves a reply that ends with SSE_REPLY_END', async () => {
    stubFetch(() => sseResponse([ACK, frame('STREAM_CHUNK', textBlock('你好')), END]))
    const result = await streamChat('hi', { credentials })
    expect(result.text).toBe('你好')
    expect(result.conversationId).toBe('conv-1')
  })

  it('rejects a reply whose stream closed early instead of returning half of it', async () => {
    stubFetch(() => sseResponse([ACK, frame('STREAM_CHUNK', textBlock('一加一'))]))
    const error = await streamChat('hi', { credentials }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(failure.message).toMatch(/incomplete/)
    expect(failure.message).toMatch(/3 characters/)
    // A retry would open a NEW thread and silently abandon this one, so the
    // partial answer is reported instead of being re-requested.
    expect(isRetryableFailure(failure)).toBe(false)
  })

  it('decodes a terminating frame split across two chunks', async () => {
    // The wire has no frame length: a frame may arrive in pieces, and only the
    // blank line closes it. Reading the verdict from a stale buffer is how a
    // finished reply gets reported as truncated (or the reverse).
    const split = frame('SSE_REPLY_END', {})
    const half = Math.floor(split.length / 2)
    stubFetch(() => sseResponse([ACK, frame('STREAM_CHUNK', textBlock('完整')), split.slice(0, half), split.slice(half)]))
    const result = await streamChat('hi', { credentials })
    expect(result.text).toBe('完整')
  })

  it('forwards deep-think deltas to the caller', async () => {
    // onThinking was missing from the wrapper that streamChat builds, so every
    // reasoning delta died between consumeStream and the shim.
    const thinking = [
      frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-2' } }),
      frame('STREAM_CHUNK', textBlock('', { blockType: 10040, blockId: 'think-1' })),
      frame('STREAM_CHUNK', textBlock('推理中', { blockId: 'think-2', parentId: 'think-1' })),
      frame('STREAM_CHUNK', textBlock('答案')),
      END,
    ]
    stubFetch(() => sseResponse(thinking))
    const deltas: string[] = []
    const result = await streamChat('hi', {
      credentials,
      callbacks: { onThinking: (delta) => deltas.push(delta) },
    })
    expect(deltas.join('')).toBe('推理中')
    expect(result.text).toBe('答案')
    expect(result.reasoningText).toBe('推理中')
  })

  it('marks a parse overflow after a partial answer as truncated, not retryable', async () => {
    // CodeRabbit full-review round 12: text already streamed to the client
    // makes an overflow a TRUNCATED answer. `transport: true` would let
    // isRetryableFailure auto-retry a turn the client has already seen half
    // of, opening a new thread and duplicating the visible half-answer.
    const fetchMock = stubFetch(() => sseResponse([
      ACK,
      frame('STREAM_CHUNK', textBlock('partial ')),
      `data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`,
    ]))
    const error = await streamChat('hi', { credentials, callbacks: { onText: () => true } }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
    // CodeRabbit round 25: prove the turn was NOT resent — a retry regression
    // would resend and duplicate the visible half-answer even though the final
    // error still classifies as truncated/non-retryable.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('treats prose flushed by SSE_ACK as delivered when the stream then goes silent', async () => {
    // CodeRabbit round 17: tool emulation buffers prose until the ACK lands.
    // onText reports false (buffered); onTurnIds then flushes the prose and
    // reports true. A silence timeout after that is a TRUNCATED answer, not a
    // retryable transport failure — the client already saw the prose.
    process.env.DSH_DOUBAO_IDLE_MS = '120'
    const encoder = new TextEncoder()
    const fetchMock = vi.fn(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(frame('STREAM_CHUNK', { content: { content_block: [textBlock('Cached prose')] } })))
        controller.enqueue(encoder.encode(ACK))
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetchMock)
    let buffered = ''
    let delivered = ''
    const error = await streamChat('hi', {
      credentials,
      callbacks: {
        onText: (delta) => {
          buffered += delta
          return false
        },
        onTurnIds: () => {
          if (buffered !== '') {
            delivered += buffered
            buffered = ''
          }
          return delivered !== ''
        },
      },
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(delivered).toBe('Cached prose')
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('counts streamed reasoning as a partial answer for overflow', async () => {
    // Reasoning-only turns are still partial answers: the user watched the
    // thinking panel fill up, so an overflow must not auto-retry either.
    const fetchMock = stubFetch(() => sseResponse([
      ACK,
      frame('STREAM_CHUNK', textBlock('', { blockType: 10040, blockId: 'think-1' })),
      frame('STREAM_CHUNK', textBlock('推理中', { blockId: 'think-2', parentId: 'think-1' })),
      `data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`,
    ]))
    const error = await streamChat('hi', { credentials, callbacks: { onThinking: () => true } }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
    // CodeRabbit round 25: the reasoning was visible, so a resend would repeat
    // it — assert the request went out exactly once.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps a parse overflow before any acknowledgement a retryable transport failure', async () => {
    // Nothing was delivered AND the task was never acknowledged (no SSE_ACK):
    // the retryable transport recovery stands.
    stubFetch(() => sseResponse([`data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`]))
    const error = await streamChat('hi', { credentials }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(false)
    expect(isRetryableFailure(failure)).toBe(true)
  })

  it('does not retry a parse overflow after the task was acknowledged', async () => {
    // CodeRabbit round 24: SSE_ACK confirms the task (it may be running /
    // billed server-side), so a later overflow is not a safe-to-resend
    // transport failure even though nothing reached the client — the transport
    // flag (and thus x-should-retry) must stay off.
    const fetchMock = stubFetch(() => sseResponse([ACK, `data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`]))
    const error = await streamChat('hi', { credentials }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(false)
    expect(isRetryableFailure(failure)).toBe(false)
    // CodeRabbit round 25: the acknowledged task must not be resent.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('converts a pre-ack connection reset into a retryable transport failure', async () => {
    // CodeRabbit round 24: a raw stream-read failure (connection reset before
    // SSE_ACK) used to propagate unclassified, so `transientNetwork` — which
    // only accepts DoubaoUpstreamError — never saw it and the direct path lost
    // its auto-retry, while the gateway path converted the same failure. It is
    // now classified as a retryable transport network error and retried once.
    const fetchMock = vi.fn(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.error(new Error('read ECONNRESET')) },
      })
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    })
    vi.stubGlobal('fetch', fetchMock)
    let retries = 0
    const error = await streamChat('hi', {
      credentials,
      callbacks: { onRetry: () => { retries += 1 } },
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(classifyDoubaoFailure(failure)).toBe('network')
    expect(isRetryableFailure(failure)).toBe(true)
    expect(failure.truncated).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(retries).toBe(1)
  })

  it('completes a turn whose end marker lands before same-chunk garbage', async () => {
    // CodeRabbit PR #33 probe scenario: the answer, SSE_REPLY_END AND the
    // overflowing tail share ONE chunk — concatenated, because separate
    // enqueues would let the consumer exit at the end frame before ever
    // reading the tail, passing even with the same-chunk fix reverted (CodeRabbit
    // round 14). The consumer breaks on the end marker before the stashed
    // overflow can fire — the complete answer must resolve.
    const garbage = `data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`
    const oneChunk = ACK + frame('STREAM_CHUNK', textBlock('完整')) + frame('SSE_REPLY_END', {}) + garbage
    stubFetch(() => sseResponse([oneChunk]))
    const result = await streamChat('hi', { credentials })
    expect(result.text).toBe('完整')
  })

  it('reports an overflow that lands before the end marker as truncated', async () => {
    // Garbage between the answer and SSE_REPLY_END: readFrames raises the
    // stashed overflow on the next pull, the end frame is never reached, and
    // the partial answer is reported as truncated (no auto-retry).
    const fetchMock = stubFetch(() => sseResponse([
      ACK,
      frame('STREAM_CHUNK', textBlock('一半')),
      `data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`,
      frame('SSE_REPLY_END', {}),
    ]))
    const error = await streamChat('hi', { credentials, callbacks: { onText: () => true } }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
    // CodeRabbit round 25: the half-answer was visible, so a resend would
    // duplicate it — assert the request went out exactly once.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('surfaces the task-runtime failure instead of a generic network error on overflow', async () => {
    // CodeRabbit PR #33: the agent_err_real_answer placeholder is retained in
    // notifyTexts but never delivered (no onText), so it must not count as a
    // partial answer. With nothing delivered and the task-runtime failure
    // already identified, the overflow must surface THAT error's recovery,
    // not a retryable network failure.
    const placeholder = frame('STREAM_MSG_NOTIFY', {
      content: {
        ext: { expose_reason: 'agent_err_real_answer' },
        content_block: [textBlock('任务占位文本')],
      },
    })
    stubFetch(() => sseResponse([ACK, placeholder, `data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`]))
    const error = await streamChat('hi', { credentials }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.code).toBe(710010702) // CODE_TASK_RUNTIME_UNAVAILABLE
    expect(failure.truncated).toBe(false)
  })

  it('surfaces the task-runtime failure instead of a generic network error on silence', async () => {
    // CodeRabbit round 20: an identified agent_err_real_answer notify must
    // survive a silent stall too, not only a parse overflow.
    process.env.DSH_DOUBAO_IDLE_MS = '20'
    const placeholder = frame('STREAM_MSG_NOTIFY', {
      content: {
        ext: { expose_reason: 'agent_err_real_answer' },
        content_block: [textBlock('task placeholder')],
      },
    })
    const encoder = new TextEncoder()
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ACK + placeholder))
      },
    })
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(stalled, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    }))))
    const error = await streamChat('hi', { credentials }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.code).toBe(710010702) // CODE_TASK_RUNTIME_UNAVAILABLE
    expect(failure.truncated).toBe(false)
    expect(isRetryableFailure(failure)).toBe(false)
  })

  it('converts a silence timeout to a retryable transport failure, not an account cooldown', async () => {
    // CodeRabbit PR #33 (major): the old conversion passed `retryable` into
    // the `rateLimited` slot — a plain timeout cooled the account as a risk
    // hit AND the missing transport flag made it non-retryable.
    // CodeRabbit round 23: a FRESH stream per fetch call — the dispatch retries
    // a silent direct timeout once, and reusing the first attempt's (locked/
    // cancelled) stream would make the second attempt fail with a fixture
    // TypeError instead of a real silence timeout. The fetch/onRetry counts
    // prove the retry happened and the FINAL error is still a classified
    // transport failure, not a fixture artifact.
    process.env.DSH_DOUBAO_FIRST_EVENT_MS = '20'
    const fetchMock = vi.fn(() => {
      const never = new ReadableStream<Uint8Array>({ start() { /* never enqueues, never closes */ } })
      return Promise.resolve(new Response(never, {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      }))
    })
    vi.stubGlobal('fetch', fetchMock)
    let retries = 0
    try {
      const error = await streamChat('hi', {
        credentials,
        callbacks: { onRetry: () => { retries += 1 } },
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(DoubaoUpstreamError)
      const failure = error as DoubaoUpstreamError
      expect(classifyDoubaoFailure(failure)).toBe('network')
      expect(isRetryableFailure(failure)).toBe(true)
      expect(failure.rateLimited).toBe(false)
      expect(failure.truncated).toBe(false)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(retries).toBe(1)
    } finally {
      delete process.env.DSH_DOUBAO_FIRST_EVENT_MS
    }
  })

  it('retries a direct silent first-event timeout once and delivers only the successful attempt', async () => {
    // CodeRabbit round 19: before this, a direct timeout before any delivery
    // returned a retryable transport failure but nothing retried it — the
    // host retry budget is zero, so a transient stall reached the user. The
    // primary attempt times out silently; the planned network retry succeeds
    // and the client sees only that result.
    process.env.DSH_DOUBAO_FIRST_EVENT_MS = '25'
    let attempts = 0
    let retries = 0
    const chunks: string[] = []
    const fetchMock = vi.fn(() => {
      attempts += 1
      if (attempts === 1) {
        const silent = new ReadableStream<Uint8Array>({ start() { /* never enqueues */ } })
        return Promise.resolve(new Response(silent, {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        }))
      }
      return Promise.resolve(sseResponse([ACK, frame('STREAM_CHUNK', textBlock('recovered')), END]))
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const result = await streamChat('hi', {
        credentials,
        callbacks: {
          onText: (delta) => { chunks.push(delta); return true },
          onRetry: () => { retries += 1 },
        },
      })
      expect(result.text).toBe('recovered')
      expect(chunks.join('')).toBe('recovered')
      expect(retries).toBe(1)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      delete process.env.DSH_DOUBAO_FIRST_EVENT_MS
    }
  })
})

describe('failure classification', () => {
  it('treats a 401 as a dead session, not a network problem', () => {
    const error = new DoubaoUpstreamError('nope', undefined, false, { httpStatus: 401 })
    expect(classifyDoubaoFailure(error)).toBe('session_dead')
    expect(isRetryableFailure(error)).toBe(false)
  })

  it('treats a 403 as risk control, NOT as a dead session', () => {
    // 401 is about the cookie jar; 403 is about the REQUEST, and on this
    // endpoint that means a WAF or slider verdict. The difference is not
    // cosmetic: `session_dead` makes the shim call `revokeSession`, which
    // blanks the account's sealed copy and parks the credential file — a
    // risk-control block would sign the user out and force a QR re-scan to
    // recover from something that never touched their login.
    const error = new DoubaoUpstreamError('blocked', undefined, false, { httpStatus: 403 })
    expect(classifyDoubaoFailure(error)).toBe('rate_limited')
    expect(classifyDoubaoFailure(error)).not.toBe('session_dead')
    // Still not retryable: retrying a challenge makes it stricter.
    expect(isRetryableFailure(error)).toBe(false)
  })

  it('treats a 429 as throttling without inferring exhausted quota', () => {
    const error = new DoubaoUpstreamError('slow down', undefined, false, { httpStatus: 429 })
    expect(classifyDoubaoFailure(error)).toBe('throttled')
    expect(isRetryableFailure(error)).toBe(false)
  })

  it('retries a 5xx but not a 4xx', () => {
    const server = new DoubaoUpstreamError('boom', undefined, false, { httpStatus: 503 })
    expect(classifyDoubaoFailure(server)).toBe('upstream')
    expect(isRetryableFailure(server)).toBe(true)

    const client = new DoubaoUpstreamError('bad request', undefined, false, { httpStatus: 400 })
    expect(classifyDoubaoFailure(client)).toBe('upstream')
    expect(isRetryableFailure(client)).toBe(false)
  })

  it('labels a transport failure as network and retryable', () => {
    const error = new DoubaoUpstreamError('socket hang up', undefined, false, { transport: true })
    expect(classifyDoubaoFailure(error)).toBe('network')
    expect(isRetryableFailure(error)).toBe(true)
  })

  it('does not call an unrecognised upstream error a network failure', () => {
    const error = new DoubaoUpstreamError('empty completion')
    expect(classifyDoubaoFailure(error)).toBe('upstream')
    expect(isRetryableFailure(error)).toBe(false)
  })

  it('never retries something that is not an upstream failure at all', () => {
    expect(isRetryableFailure(new TypeError('x is not a function'))).toBe(false)
  // A slider challenge must never enter the host's default RATE_LIMIT retry set.
  expect(errorCodeFor('rate_limited', false)).toBe('RISK_CHALLENGE')
  expect(errorCodeFor('rate_limited', true)).toBe('RISK_CHALLENGE')
  expect(errorCodeFor('quota_exhausted', false)).toBe('RATE_LIMIT')
  })

  it('reports missing credentials as a dead session', async () => {
    stubFetch(() => sseResponse([END]))
    const error = await streamChat('hi', {
      credentials: { ok: false, reason: 'not signed in', header: '', pairs: new Map() },
    }).catch((caught: unknown) => caught)
    expect(classifyDoubaoFailure(error as DoubaoUpstreamError)).toBe('session_dead')
  })

  it('declares the native streaming response semantics on direct requests', async () => {
    let init: RequestInit | undefined
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, requestInit?: RequestInit) => {
      init = requestInit
      return sseResponse([ACK, frame('STREAM_CHUNK', { content: { content_block: [textBlock('ok')] } }), END])
    }))

    await expect(streamChat('hi', { credentials })).resolves.toMatchObject({ text: 'ok' })
    const headers = new Headers(init?.headers)
    expect(headers.get('accept')).toBe('text/event-stream')
    expect(headers.get('cache-control')).toBe('no-cache')
  })

  it('wraps a refused connection as a retryable transport failure', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fetch failed'))))
    const error = await streamChat('hi', { credentials }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(error as DoubaoUpstreamError)).toBe('network')
    expect(isRetryableFailure(error)).toBe(true)
  })
})
