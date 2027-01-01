/**
 * doubao-gw integration tests: the plugin's former direct reverse-proxy egress
 * is replaced by the local OpenAI-compatible gateway. A real loopback HTTP
 * server stands in for doubao-gw; no real Doubao upstream is contacted.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  gatewayConfig,
  gatewayCredentials,
  gatewayEnabled,
  gatewayListModels,
  gatewayProbe,
  gatewayQuotaFetch,
  gatewayStreamChat,
  invalidateGatewayConfig,
} from '../src/doubao-gateway.ts'
import {
  DoubaoUpstreamError,
  chat,
  classifyDoubaoFailure,
  ensureProject,
  isInvalidParamFailure,
  isRetryableFailure,
  isRiskChallengeFailure,
  probeAccount,
  stopGeneration,
  streamChat,
} from '../src/doubao-upstream.ts'
import { MAX_STREAM_PARSE_BYTES } from '../src/doubao-stream.ts'
import { invalidateDiscovery, refreshDiscovery } from '../src/doubao-discovery.ts'
import { fetchQuota, invalidateQuotaCache } from '../src/doubao-quota.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { invalidateAccountCredentialCache, resetAccountsCache } from '../src/doubao-accounts.ts'
import { resetRotationState } from '../src/doubao-rotation.ts'

const TEST_KEY = 'gw-test-key'

interface Recorded {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, any> | undefined
}

let server: Server
let gatewayUrl = ''
let requests: Recorded[] = []
let home = ''
let shim: DoubaoShim | undefined
// CodeRabbit round 17: the GW_SILENT_FIRST server watchdog drops the socket at
// 800ms. If the client first-event timeout were not effective, that drop alone
// would produce a retryable error and let the test pass. The client assertions
// require this flag to still be false.
let silentFirstFallbackFired = false
// CodeRabbit round 22: the GW_RETRY_ABORT fixture sets this once the 503 is on
// the wire. The client then processes the error synchronously (no I/O) and
// enters the retryAfterMs wait — the test aborts only after this flag plus a
// margin, so the abort deterministically lands INSIDE the wait instead of
// killing the first fetch (which would pass even with the signal handling
// removed from the wait).
let retryAbortResponseFlushed = false
const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'DOUBAO_GW_CONFIG', 'DOUBAO_GW_URL', 'DOUBAO_GW_API_KEY', 'DOUBAO_GW_KEY_FILE',
  'DSH_DOUBAO_UPSTREAM', 'DSH_DOUBAO_GATEWAY', 'HOME', 'USERPROFILE',
  'DSH_DOUBAO_RISK_STATE_PATH', 'DSH_DOUBAO_BROWSER_RELAY', 'DSH_DOUBAO_DESKTOP_BRIDGE',
  'DSH_DOUBAO_GATEWAY_FIRST_EVENT_MS', 'DSH_DOUBAO_GATEWAY_IDLE_MS',
]

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(text)
}

function sse(res: ServerResponse, frames: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const frame of frames) res.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
  res.end()
}

function chunk(delta: Record<string, unknown>, finish: string | null = null): unknown {
  return {
    id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'gw',
    choices: [{ index: 0, delta, finish_reason: finish }],
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

beforeAll(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? '/'
      const raw = await readBody(req)
      let body: Record<string, any> | undefined
      try {
        body = raw === '' ? undefined : JSON.parse(raw) as Record<string, any>
      } catch {
        body = undefined
      }
      requests.push({ method: req.method ?? 'GET', url, headers: req.headers, body })
      const path = url.split('?')[0] ?? '/'
      if (path === '/healthz') {
        sendJson(res, 200, {
          ok: true, identity: { ok: true, source: 'test-cdp' }, catalog: { count: 3, work_count: 1, chat_count: 1 },
          accounts: { count: 1, eligible: 1 },
        })
        return
      }
      if (req.headers.authorization !== `Bearer ${TEST_KEY}`) {
        sendJson(res, 401, { error: { message: 'invalid or missing local API key', type: 'authentication_error', code: 'invalid_api_key' } })
        return
      }
      if (path === '/v1/models') {
        sendJson(res, 200, {
          object: 'list',
          data: [
            {
              id: 'doubao-glm-5.4', object: 'model', name: 'GLM 5.4', display_name: 'GLM 5.4', mode: 'work',
              mode_id: '3', agent_mode: 1, menu_type: 'need_deep_think', task_only: true,
              doubao_model_item_key: 'wk-key-1', rate: { text: '0.80x', kind: 'ratio' },
              reasoning: { default: 5, options: [{ level: 3, name: '低' }, { level: 5, name: '高' }, { level: 7, name: '最高' }] },
            },
            {
              id: 'doubao-fast', object: 'model', name: '快速', mode: 'chat', mode_id: '1', agent_mode: 2,
              menu_type: 'use_deep_think', task_only: false, doubao_model_item_key: '0',
              reasoning: { default: 3, options: [{ level: 3, name: '低' }, { level: 4, name: '中' }, { level: 5, name: '高' }] },
            },
            { id: 'gpt-4o', object: 'model', alias: true, root: 'doubao-glm-5.4' },
          ],
        })
        return
      }
      if (path === '/v1/quota') {
        sendJson(res, 200, {
          code: 0,
          data: {
            current_subscription: { display: { short_name: '测试套餐' } },
            member_info: { hasActiveSubscription: true },
            window_limit_section: {
              usage_exhausted: false,
              window_limit_groups: [{
                feature_group_name: '套餐',
                window_limits: [{
                  window_type: 4, used_percent: 40, start_time: 1000000, end_time: 20000000,
                  total_amount: '1,000', used_amount: '400',
                }],
              }],
            },
            incentive_quota_section: {
              usage_exhausted: false,
              window_limit_groups: [{
                feature_group_name: '活动赠送额度',
                window_limits: [{ window_type: 3, used_percent: 10, end_time: 20000000, total_amount: '2,000', used_amount: '200' }],
              }],
            },
          },
        })
        return
      }
      if (path === '/v1/chat/completions') {
        const prompt = String(body?.messages?.[0]?.content ?? '')
        if (prompt.includes('ERR_RATE')) {
          sendJson(res, 429, {
            error: { message: 'Trae gated', type: 'upstream_error', code: 'upstream_rate_limited', upstream: { kind: 'rate_limit' } },
          }, { 'retry-after': '180' })
          return
        }
        if (prompt.includes('ERR_VERIFY')) {
          sendJson(res, 403, {
            error: { message: 'verify required', type: 'upstream_error', code: 'upstream_verify_required', upstream: { kind: 'verify' } },
          })
          return
        }
        if (prompt.includes('ERR_AUTH')) {
          sendJson(res, 502, {
            error: { message: 'session rejected', type: 'upstream_error', code: 'upstream_auth_failed', upstream: { kind: 'auth' } },
          })
          return
        }
        if (prompt.includes('ERR_PARAM')) {
          sendJson(res, 400, {
            error: { message: 'invalid param', type: 'upstream_error', code: 'upstream_invalid_param', upstream: { kind: 'param' } },
          })
          return
        }
        if (prompt.includes('ERR_EMPTY')) {
          sse(res, ['[DONE]'])
          return
        }
        if (prompt.includes('OVERFLOW_AFTER_TEXT') || prompt.includes('OVERFLOW_NO_TEXT')) {
          // A legitimate delta (only for AFTER_TEXT), then a huge INCOMPLETE
          // `data:` line — no trailing newline, so the parser overflows while
          // accumulating it (CodeRabbit full-review round 12).
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          if (prompt.includes('OVERFLOW_AFTER_TEXT')) {
            res.write(`data: ${JSON.stringify(chunk({ content: 'partial ' }))}\n\n`)
          }
          res.write(`data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`)
          res.end()
          return
        }
        if (prompt.includes('GW_RETRY_ONCE')) {
          // CodeRabbit round 15: the FIRST attempt dies before any output
          // (retryable transport, undelivered); the dispatch layer must resend
          // and the client must see only the successful result.
          const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_RETRY_ONCE now').length
          if (attempts <= 1) {
            res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
            res.destroy()
            return
          }
          sse(res, [chunk({ content: 'Recovered' }), chunk({}, 'stop'), '[DONE]'])
          return
        }
        if (prompt === 'GW_SILENT_FIRST now') {
          // CodeRabbit round 16: the FIRST attempt sends headers and not a
          // single byte of body (first-event timeout, undelivered); the retry
          // succeeds and the client receives only that result.
          const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_SILENT_FIRST now').length
          if (attempts <= 1) {
            res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
            res.flushHeaders()
            setTimeout(() => { silentFirstFallbackFired = true; res.destroy() }, 800).unref()
            return
          }
          sse(res, [chunk({ content: 'Recovered' }), chunk({}, 'stop'), '[DONE]'])
          return
        }
        if (prompt === 'GW_DELIVER_THEN_RESET now') {
          // CodeRabbit round 16: a delta reaches the client FIRST, then the
          // socket is reset. The failure must be a truncated answer (no retry),
          // never a retryable transport error.
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          res.write(`data: ${JSON.stringify(chunk({ reasoning_content: 'visible-thought ' }))}\n\n`)
          setTimeout(() => res.destroy(), 30).unref()
          return
        }
        if (prompt === 'GW_DONE_THEN_GARBAGE now') {
          // CodeRabbit PR #33: the answer and [DONE] are complete; a huge
          // un-terminated data line AFTER [DONE] must not fail the turn.
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          res.write(`data: ${JSON.stringify(chunk({ content: 'Complete' }))}\n\ndata: [DONE]\n\ndata: ${'y'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`)
          res.end()
          return
        }
        if (prompt === 'GW_BUFFERED_NOTICE now') {
          // CodeRabbit round 16: the first attempt streams only a quota-notice
          // prefix, which the shim buffers (NOT delivered), then the socket
          // resets. The retry must recover transparently.
          const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_BUFFERED_NOTICE now').length
          if (attempts <= 1) {
            res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
            res.write(`data: ${JSON.stringify(chunk({ content: '本月额度已用完' }))}\n\n`)
            setTimeout(() => res.destroy(), 30).unref()
            return
          }
          sse(res, [chunk({ content: 'Recovered' }), chunk({}, 'stop'), '[DONE]'])
          return
        }
        if (prompt.includes('GW_CONTENT_BLOCKED')) {
          // CodeRabbit round 19: a business rejection carried inside an SSE
          // error event. handleEvent turns any error event into a 502 envelope;
          // dispatch must NOT resend something moderation already refused.
          sse(res, [{ error: { message: 'blocked by moderation', code: 'content_blocked' } }])
          return
        }
        if (prompt.includes('GW_NUMERIC_PARAM_FAIL')) {
          // CodeRabbit round 25: a NUMERIC business code (710020202 invalid
          // param) in an SSE error frame. The producer (_SseWriter.error) sends
          // `error.code or error.kind`, which can be numeric; gatewayFailure
          // must classify it as terminal so the dispatch does NOT resend.
          sse(res, [{ error: { message: 'invalid param', code: 710020202 } }])
          return
        }
        if (prompt.includes('GW_NUMERIC_VERIFY')) {
          // CodeRabbit round 28: the producer (_SseWriter.error) carries the
          // StreamError's kind as `upstream.kind`. A verify-classified 710022004
          // must classify rate_limited (send the user to the slider), not
          // throttled (pause the account) — the old payload lost the kind and
          // the numeric branch fell to throttled for BOTH.
          sse(res, [{ error: { message: 'verify required', code: 710022004, upstream: { kind: 'verify' } } }])
          return
        }
        if (prompt.includes('GW_ACP_TIMEOUT')) {
          // CodeRabbit round 28: the gateway's ACP backend timed out. The
          // cancellation is NOT confirmed (the CLI may still be running the old
          // turn), so the producer marks the error frame truncated regardless of
          // whether a tool ran. The dispatch must surface the failure, not
          // resend into the possibly-still-running session — exactly one
          // request.
          sse(res, [{ error: { message: 'ACP 超时', code: 'acp_timeout', upstream: { kind: 'network' }, truncated: true } }])
          return
        }
        if (prompt.includes('GW_TOOL_THEN_FAIL')) {
          // CodeRabbit round 25: a tool/plan step (a real side effect) is
          // emitted, then the turn fails. The gateway marks the error truncated
          // so the plugin dispatch does NOT resend — a resend would re-run the
          // tool. The error class (upstream_timeout → 502 upstream) would
          // otherwise be a retryable transient failure.
          sse(res, [
            chunk({ reasoning_content: '[tool] Bash' }),
            { error: { message: 'connection reset after tool', code: 'upstream_timeout', truncated: true } },
          ])
          return
        }
        if (prompt.includes('GW_TOOL_THEN_RESET')) {
          // CodeRabbit round 27: the tool step is followed by the dedicated
          // doubao_tool_activity frame, then the socket dies WITHOUT any error
          // frame — the truncated flag on an error frame alone cannot cover
          // this. The plugin must record the side-effect signal from the frame
          // and mark the resulting bare transport failure truncated, so the
          // dispatch does not resend (which would re-run the tool).
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          res.write(`data: ${JSON.stringify(chunk({ reasoning_content: '[tool] Bash' }))}\n\n`)
          res.write(`data: ${JSON.stringify({ doubao_tool_activity: true })}\n\n`)
          setTimeout(() => res.destroy(), 20).unref()
          return
        }
        if (prompt.includes('GW_TOOL_ACTIVITY_SILENT')) {
          // CodeRabbit round 31: a real tool side effect happens (the gateway
          // emits the dedicated frame right after the step) and then the stream
          // goes SILENT — no error frame ever arrives. The plugin's idle budget
          // expires; the transport catch must honor the recorded side effect
          // and mark the failure truncated so the dispatch does not resend
          // (which would run the tool a second time).
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          res.write(`data: ${JSON.stringify(chunk({ reasoning_content: '[tool] Bash' }))}\n\n`)
          res.write(`data: ${JSON.stringify({ doubao_tool_activity: true })}\n\n`)
          return
        }
        if (prompt === 'GW_RETRY_AFTER now') {
          const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_RETRY_AFTER now').length
          if (attempts <= 1) {
            sendJson(res, 503, {
              error: { message: 'busy', type: 'upstream_error', code: 'upstream_timeout', upstream: { kind: 'timeout' } },
            }, { 'retry-after': '0.12' })
            return
          }
          sse(res, [chunk({ content: 'Recovered' }), chunk({}, 'stop'), '[DONE]'])
          return
        }
        if (prompt === 'GW_RETRY_AFTER_TOO_LONG now') {
          sendJson(res, 503, {
            error: { message: 'busy long', type: 'upstream_error', code: 'upstream_timeout', upstream: { kind: 'timeout' } },
          }, { 'retry-after': '10' })
          return
        }
        if (prompt === 'GW_RETRY_ABORT now') {
          sendJson(res, 503, {
            error: { message: 'busy abort', type: 'upstream_error', code: 'upstream_timeout', upstream: { kind: 'timeout' } },
          }, { 'retry-after': '5' })
          // CodeRabbit round 22 sync point: the 503 is now on the wire.
          retryAbortResponseFlushed = true
          return
        }
        if (prompt === 'IMAGE_GEN_TRANSIENT_FAIL now') {
          sendJson(res, 503, {
            error: { message: 'image timeout', type: 'upstream_error', code: 'upstream_timeout', upstream: { kind: 'timeout' } },
          })
          return
        }
        if (prompt.includes('IMAGE_GEN')) {
          sse(res, [
            { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'gw', choices: [], doubao_images: ['https://img.test/a.png'] },
            chunk({}, 'stop'),
            '[DONE]',
          ])
          return
        }
        sse(res, [
          chunk({ role: 'assistant', reasoning_content: 'think ' }),
          chunk({ reasoning_content: 'more' }),
          chunk({ content: 'Hel' }),
          chunk({ content: 'lo' }),
          chunk({}, 'stop'),
          '[DONE]',
        ])
        return
      }
      sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } })
    })()
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('fake gateway did not bind')
  gatewayUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  home = mkdtempSync(join(tmpdir(), 'doubao-gw-test-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  writeFileSync(join(home, 'doubao-gw.json'), JSON.stringify({ url: gatewayUrl, apiKey: TEST_KEY }), 'utf8')
  process.env.DOUBAO_GW_CONFIG = join(home, 'doubao-gw.json')
  process.env.DSH_DOUBAO_UPSTREAM = 'gateway'
  delete process.env.DOUBAO_GW_URL
  delete process.env.DOUBAO_GW_API_KEY
  delete process.env.DOUBAO_GW_KEY_FILE
  process.env.DSH_DOUBAO_RISK_STATE_PATH = join(home, 'circuit.json')
  process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
  process.env.DSH_DOUBAO_DESKTOP_BRIDGE = '0'
  requests = []
  retryAbortResponseFlushed = false
  invalidateGatewayConfig()
  invalidateDiscovery()
  invalidateQuotaCache()
  resetRotationState()
  resetAccountsCache()
  invalidateAccountCredentialCache()
})

afterEach(async () => {
  await shim?.close()
  shim = undefined
  invalidateDiscovery()
  invalidateQuotaCache()
  resetRotationState()
  resetAccountsCache()
  invalidateAccountCredentialCache()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  invalidateGatewayConfig()
  rmSync(home, { recursive: true, force: true })
})

describe('doubao-gateway config', () => {
  it('is on by default, forced by DSH_DOUBAO_UPSTREAM=gateway, and restorable to direct', () => {
    // beforeEach sets DSH_DOUBAO_UPSTREAM=gateway (wins over the suite's DSH_DOUBAO_GATEWAY=0).
    expect(gatewayEnabled()).toBe(true)
    // default install: no env at all → gateway mode unless explicitly killed.
    delete process.env.DSH_DOUBAO_UPSTREAM
    delete process.env.DSH_DOUBAO_GATEWAY
    expect(gatewayEnabled()).toBe(true)
    process.env.DSH_DOUBAO_GATEWAY = '0'
    expect(gatewayEnabled()).toBe(false)
    // an explicit "gateway" wins over the legacy kill switch (tests/tools)
    process.env.DSH_DOUBAO_UPSTREAM = 'gateway'
    expect(gatewayEnabled()).toBe(true)
    process.env.DSH_DOUBAO_UPSTREAM = 'direct'
    expect(gatewayEnabled()).toBe(false)
    process.env.DSH_DOUBAO_UPSTREAM = 'gateway'
    process.env.DSH_DOUBAO_GATEWAY = 'off'
    expect(gatewayEnabled()).toBe(true)
  })

  it('reads url + apiKey from ~/.dsh/doubao-gw.json', () => {
    expect(gatewayConfig()).toEqual({ url: gatewayUrl, apiKey: TEST_KEY })
    const creds = gatewayCredentials()
    expect(creds.ok).toBe(true)
    expect(creds.pairs.size).toBe(0)
  })
})

describe('gatewayStreamChat', () => {
  it('maps OpenAI SSE deltas back to StreamCallbacks + DoubaoChatResult', async () => {
    const seenText: string[] = []
    const seenThinking: string[] = []
    const seenIds: Array<{ conversationId?: string; questionId?: string }> = []
    let accepted = 0
    const result = await gatewayStreamChat('hello-gw', {
      modelKey: 'wk-key-1',
      reasoningLevel: 'mid',
      deepThink: false,
      callbacks: {
        onText: (delta, source) => {
          seenText.push(`${source ?? 'none'}:${delta}`)
          return true
        },
        onThinking: (delta) => {
          seenThinking.push(delta)
          return true
        },
        onTurnIds: (ids) => {
          seenIds.push(ids)
        },
        onAccepted: () => {
          accepted += 1
        },
      },
    }, DoubaoUpstreamError)
    expect(result.text).toBe('Hello')
    expect(result.reasoningText).toBe('think more')
    expect(result.thinking).toBe(true)
    expect(result.images).toEqual([])
    expect(seenText).toEqual(['chunk:Hel', 'chunk:lo'])
    expect(seenThinking).toEqual(['think ', 'more'])
    expect(seenIds.length).toBe(1)
    expect(seenIds[0]?.conversationId).toBe('doubao-gw')
    expect(accepted).toBe(1)
    const call = requests.find((r) => r.url === '/v1/chat/completions')
    expect(call?.method).toBe('POST')
    expect(call?.headers.authorization).toBe(`Bearer ${TEST_KEY}`)
    expect(call?.body?.model).toBe('wk-key-1')
    expect(call?.body?.stream).toBe(true)
    expect(call?.body?.reasoning_effort).toBe('mid')
    expect(call?.body?.messages).toEqual([{ role: 'user', content: 'hello-gw' }])
    expect(call?.headers['x-doubao-deep-think']).toBe('0')
    expect(call?.headers['x-doubao-skill']).toBeUndefined()
  })

  it('publishes synthetic turn ids only after a callback reports delivery', async () => {
    // CodeRabbit round 18: role/delta arrival alone must not publish the
    // gateway ACK used by the shim turn stopper. A buffered-only attempt
    // reports onText false; when it later times out and is retried, onRetry
    // resets the shim and there must be no stale turn id claimed and cleared.
    const seenIds: Array<{ conversationId?: string; questionId?: string }> = []
    let accepted = 0
    const result = await gatewayStreamChat('hello-gw', {
      modelKey: 'wk-key-1',
      callbacks: {
        onText: () => false,
        onThinking: () => false,
        onTurnIds: (ids) => { seenIds.push(ids) },
        onAccepted: () => { accepted += 1 },
      },
    }, DoubaoUpstreamError)
    expect(result.text).toBe('Hello')
    expect(accepted).toBe(1)
    expect(seenIds).toEqual([])
  })

  it('forwards skill + carrier model and collects doubao_images', async () => {
    const result = await gatewayStreamChat('IMAGE_GEN a cat', {
      modelKey: 'image-gen',
      skill: 'imageGen',
      deepThink: false,
    }, DoubaoUpstreamError)
    expect(result.text).toBe('')
    expect(result.images).toEqual([{ url: 'https://img.test/a.png' }])
    const call = requests.find((r) => r.url === '/v1/chat/completions')
    expect(call?.body?.model).toBe('0') // image-gen alias → carrier model key
    expect(call?.headers['x-doubao-skill']).toBe('imageGen')
  })

  it('maps gateway failures onto DoubaoUpstreamError kinds', async () => {
    const cases: Array<[string, string, boolean?]> = [
      ['ERR_RATE now', 'throttled'],
      ['ERR_VERIFY now', 'rate_limited', true],
      ['ERR_AUTH now', 'session_dead'],
      ['ERR_PARAM now', 'upstream'],
    ]
    for (const [prompt, kind, rateLimited] of cases) {
      let caught: unknown
      try {
        await gatewayStreamChat(prompt, {}, DoubaoUpstreamError)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DoubaoUpstreamError)
      const err = caught as DoubaoUpstreamError
      expect(classifyDoubaoFailure(err)).toBe(kind)
      if (rateLimited === true) expect(isRiskChallengeFailure(err)).toBe(true)
    }
    const rateCall = requests.find((r) => r.body?.messages?.[0]?.content === 'ERR_RATE now')
    expect(rateCall).toBeDefined()
    // Retry-After was mapped to retryAfterMs on the thrown error? Classification above already proved kind.
    await expect(gatewayStreamChat('ERR_EMPTY now', {}, DoubaoUpstreamError)).rejects.toMatchObject({ name: 'DoubaoUpstreamError' })
    await expect(gatewayStreamChat('ERR_PARAM now', {}, DoubaoUpstreamError)).rejects.toMatchObject({ code: 710020202 })
  })

  it('marks an overflow after a partial answer as truncated, not retryable', async () => {
    // CodeRabbit full-review round 12 + PR #33 round 14: the STREAMING shim
    // passes onText, so the delta really reached the client — an overflow
    // after it is a truncated answer, and `transport: true` would let
    // isRetryableFailure auto-retry a half-seen turn.
    let caught: unknown
    try {
      await gatewayStreamChat('OVERFLOW_AFTER_TEXT now', {
        callbacks: { onText: () => true },
      }, DoubaoUpstreamError)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const err = caught as DoubaoUpstreamError
    expect(err.truncated).toBe(true)
    expect(isRetryableFailure(err)).toBe(false)
  })

  it('keeps an overflow retryable when no callback made the text visible', async () => {
    // CodeRabbit round 14: a non-stream caller gets no onText — the partial
    // text was never client-visible (and cached images ship with the RESULT,
    // not mid-turn), so the retryable transport recovery stands.
    let caught: unknown
    try {
      await gatewayStreamChat('OVERFLOW_AFTER_TEXT now', {}, DoubaoUpstreamError)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const err = caught as DoubaoUpstreamError
    expect(err.truncated).toBe(false)
    expect(isRetryableFailure(err)).toBe(true)
  })

  it('stops reading at [DONE] so trailing garbage cannot fail a completed answer', async () => {
    // CodeRabbit PR #33 thread: the answer and [DONE] completed; a huge
    // unterminated line AFTER [DONE] must not turn the turn into a failure.
    const result = await gatewayStreamChat('GW_DONE_THEN_GARBAGE now', {}, DoubaoUpstreamError)
    expect(result.text).toBe('Complete')
  })

  it('keeps an overflow before any answer a retryable transport failure', async () => {
    // Nothing was delivered: the retryable transport recovery stands.
    let caught: unknown
    try {
      await gatewayStreamChat('OVERFLOW_NO_TEXT now', {}, DoubaoUpstreamError)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const err = caught as DoubaoUpstreamError
    expect(err.truncated).toBe(false)
    expect(isRetryableFailure(err)).toBe(true)
  })
})

describe('doubao-upstream delegation in gateway mode', () => {
  it('streamChat goes through doubao-gw, stopGeneration is local, projects are refused', async () => {
    const result = await streamChat('hello-streamchat', { modelKey: 'wk-key-1', reasoningLevel: 'high' })
    expect(result.text).toBe('Hello')
    expect(result.reasoningText).toBe('think more')
    const call = requests.find((r) => r.url === '/v1/chat/completions')
    expect(call?.body?.messages?.[0]?.content).toBe('hello-streamchat')
    expect(call?.body?.reasoning_effort).toBe('high')
    await expect(stopGeneration(gatewayCredentials(), { conversationId: 'c', questionId: 'q' })).resolves.toBeUndefined()
    await expect(ensureProject(gatewayCredentials(), 'proj')).rejects.toThrow(/不支持豆包「项目」/)
    const probe = await probeAccount(gatewayCredentials())
    expect(probe.ok).toBe(true)
    expect(requests.some((r) => r.url === '/healthz')).toBe(true)
    expect(requests.some((r) => r.url === '/v1/models')).toBe(true)
  })

  it('resends a gateway failure that happened before any delivery', async () => {
    // CodeRabbit round 15: an undelivered retryable transport error must not
    // reach the user — the dispatch layer resends once, and the client sees
    // only the successful result. Two attempts recorded, one result returned.
    const result = await streamChat('GW_RETRY_ONCE now', {}, DoubaoUpstreamError)
    expect(result.text).toBe('Recovered')
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_RETRY_ONCE now')
    expect(attempts).toHaveLength(2)
  })

  it('resends a gateway silent first-event timeout and delivers only the successful attempt', async () => {
    // CodeRabbit round 16: chat() is streamChat(), so the dispatch retry covers
    // it. First gateway request sends headers and no bytes (first-event
    // timeout); the second succeeds; the client sees only the success.
    process.env.DSH_DOUBAO_GATEWAY_FIRST_EVENT_MS = '120'
    silentFirstFallbackFired = false
    const chunks: string[] = []
    let retries = 0
    const result = await chat('GW_SILENT_FIRST now', {
      callbacks: {
        onText: (delta) => { chunks.push(delta); return true },
        onRetry: () => {
          retries += 1
          // The retry must be caused by the 120ms client-side first-event
          // timeout, not by the server's 800ms fallback destroy.
          expect(silentFirstFallbackFired).toBe(false)
        },
      },
    })
    expect(result.text).toBe('Recovered')
    expect(chunks.join('')).toBe('Recovered')
    expect(retries).toBe(1)
    expect(silentFirstFallbackFired).toBe(false)
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_SILENT_FIRST now')
    expect(attempts).toHaveLength(2)
  })

  it('waits for a short retryAfterMs before the single gateway resend', async () => {
    // CodeRabbit round 20: gateway transient failures carry Retry-After as
    // retryAfterMs; the dispatch retry must respect the hint.
    const started = Date.now()
    let retries = 0
    const result = await streamChat('GW_RETRY_AFTER now', {
      callbacks: { onRetry: () => { retries += 1 } },
    })
    expect(result.text).toBe('Recovered')
    expect(Date.now() - started).toBeGreaterThanOrEqual(90)
    expect(retries).toBe(1)
    expect(requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_RETRY_AFTER now')).toHaveLength(2)
  })

  it('does not resend when retryAfterMs exceeds the bounded wait', async () => {
    // CodeRabbit round 20: a long Retry-After must fail fast instead of
    // blocking the turn (or ignoring the hint and retrying immediately).
    let retries = 0
    const caught = await streamChat('GW_RETRY_AFTER_TOO_LONG now', {
      callbacks: { onRetry: () => { retries += 1 } },
    }).catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.retryAfterMs).toBe(10000)
    expect(retries).toBe(0)
    expect(requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_RETRY_AFTER_TOO_LONG now')).toHaveLength(1)
  })

  it('aborts a gateway retry wait when the caller signal fires', async () => {
    // CodeRabbit round 20 + round 22: the retryAfterMs wait must observe
    // options.signal. The abort must land while the client is INSIDE the wait,
    // not while it is still processing the first error — otherwise the abort
    // would merely kill the first fetch and the test would pass even with the
    // signal handling removed from the wait. The fixture flags when the 503
    // hit the wire; the client then parses it synchronously (no I/O) and
    // enters the 5s wait, so a 300ms margin after the flush lands the abort
    // deterministically inside the wait. With the signal handling removed, the
    // wait runs to completion and a second request is sent — both assertions
    // below then fail.
    const controller = new AbortController()
    const caught = streamChat('GW_RETRY_ABORT now', {
      signal: controller.signal,
    }).catch((error: unknown) => error)
    // Sync point: wait until the server has flushed the 503 (the client is
    // about to process it), then give it a deterministic margin to enter the
    // retry wait before aborting.
    for (let i = 0; i < 600 && !retryAbortResponseFlushed; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
    controller.abort()
    // CodeRabbit round 26: the abort must terminate the wait IMMEDIATELY, not
    // after the full Retry-After (5s). Without signal handling in the wait,
    // `caught` still resolves with AbortError + one request once the 5s wait
    // elapses — Node rejects the already-aborted signal before the second fetch
    // sends — so the assertions below would pass anyway. Race a 1s deadline
    // (clearly shorter than the ~5s remaining wait): if the wait has not ended
    // by then, the abort did not interrupt it, and the test fails.
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => reject(new Error('retry wait did not terminate within 1s of abort')), 1_000)
      deadlineTimer.unref?.()
    })
    let result: unknown
    try {
      result = await Promise.race([caught, deadline])
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
    }
    expect((result as Error).name).toBe('AbortError')
    expect(requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_RETRY_ABORT now')).toHaveLength(1)
  })

  it('does not resend an image generation request after a transient gateway failure', async () => {
    // CodeRabbit round 20: image generation is non-idempotent; a resend would
    // regenerate the image and consume quota twice. The error remains
    // retryable for the caller, but dispatch must not resend it.
    const caught = await streamChat('IMAGE_GEN_TRANSIENT_FAIL now', {
      skill: 'imageGen',
    }).catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(isRetryableFailure(failure)).toBe(true)
    expect(requests.filter((r) => r.body?.messages?.[0]?.content === 'IMAGE_GEN_TRANSIENT_FAIL now')).toHaveLength(1)
  })

  it('does not resend a gateway content rejection carried in a 502 error envelope', async () => {
    // CodeRabbit round 19: content moderation arrives through gatewayFailure
    // with httpStatus 502 and kindHint content_blocked. isRetryableFailure
    // used to see only the status and the dispatch retry sent the refused
    // prompt a second time. Business verdicts are terminal; one request only.
    let retries = 0
    let caught: unknown
    try {
      await chat('GW_CONTENT_BLOCKED now', {
        callbacks: { onRetry: () => { retries += 1 } },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.kindHint).toBe('content_blocked')
    expect(isRetryableFailure(failure)).toBe(false)
    expect(retries).toBe(0)
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_CONTENT_BLOCKED now')
    expect(attempts).toHaveLength(1)
  })

  it('does not resend a numeric invalid-param business rejection', async () => {
    // CodeRabbit round 25: the SSE error frame carries the NUMERIC business code
    // 710020202. The producer (_SseWriter.error) sends `error.code or error.kind`,
    // which can be numeric; without numeric-code classification it would flatten
    // into a generic retryable 502 upstream error and the dispatch would resend a
    // terminal parameter rejection.
    let retries = 0
    let caught: unknown
    try {
      await chat('GW_NUMERIC_PARAM_FAIL now', {
        callbacks: { onRetry: () => { retries += 1 } },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.code).toBe(710020202)
    expect(isInvalidParamFailure(failure)).toBe(true)
    // The dispatch gate (isTransientGatewayFailure) excludes an invalid-param
    // rejection even though its synthetic 502 would otherwise look retryable,
    // so the terminal rejection is sent exactly once.
    expect(retries).toBe(0)
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_NUMERIC_PARAM_FAIL now')
    expect(attempts).toHaveLength(1)
  })

  it('classifies a verify 710022004 error frame as rate_limited, not throttled', async () => {
    // CodeRabbit round 28: the producer (_SseWriter.error) carries the
    // StreamError's kind as `upstream.kind`. Without it the numeric branch
    // classified BOTH verify and plain rate-limit 710022004 as throttled — a
    // slider challenge would pause the account instead of telling the user to
    // clear the verification.
    let caught: unknown
    try {
      await chat('GW_NUMERIC_VERIFY now', {})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.code).toBe(710022004)
    expect(classifyDoubaoFailure(failure)).toBe('rate_limited')
    expect(failure.rateLimited).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
  })

  it('does not resend a gateway turn whose ACP backend timed out', async () => {
    // CodeRabbit round 28: the gateway's ACP backend timed out — the CLI turn
    // was cancelled but the cancellation is NOT confirmed, so the producer marks
    // the error frame truncated. The dispatch must NOT resend into the
    // possibly-still-running session (which could also re-run a tool executing
    // at the timeout boundary).
    let retries = 0
    let caught: unknown
    try {
      await chat('GW_ACP_TIMEOUT now', {
        callbacks: { onRetry: () => { retries += 1 } },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(retries).toBe(0)
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_ACP_TIMEOUT now')
    expect(attempts).toHaveLength(1)
  })

  it('does not resend a gateway turn that went silent after tool activity', async () => {
    // CodeRabbit round 31: a tool side effect happens, then the stream goes
    // SILENT with no error frame. The transport catch must honor the recorded
    // doubao_tool_activity signal and mark the silence timeout truncated — a
    // resend would run the tool a second time. A non-stream caller (no
    // onText/onThinking) never reports delivery, so only the side-effect
    // signal blocks the resend here.
    process.env.DSH_DOUBAO_GATEWAY_FIRST_EVENT_MS = '150'
    process.env.DSH_DOUBAO_GATEWAY_IDLE_MS = '150'
    let retries = 0
    let caught: unknown
    try {
      await chat('GW_TOOL_ACTIVITY_SILENT now', {
        callbacks: { onRetry: () => { retries += 1 } },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(retries).toBe(0)
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_TOOL_ACTIVITY_SILENT now')
    expect(attempts).toHaveLength(1)
  })

  it('does not resend a gateway turn that failed after a tool step', async () => {
    // CodeRabbit round 25: the gateway emitted a tool/plan step (a real side
    // effect) and then the turn failed. The error class (upstream_timeout → 502
    // upstream) would otherwise be a retryable transient failure and the
    // dispatch would resend — re-executing the tool. The gateway marks it
    // truncated, so the dispatch honors !error.truncated and sends once. A
    // non-stream caller (no onText/onThinking) means the partial-answer check
    // alone would NOT block the resend, so this pins the gateway-side signal.
    let retries = 0
    let caught: unknown
    try {
      await chat('GW_TOOL_THEN_FAIL now', {
        callbacks: { onRetry: () => { retries += 1 } },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(retries).toBe(0)
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_TOOL_THEN_FAIL now')
    expect(attempts).toHaveLength(1)
  })

  it('does not resend a gateway turn whose stream died after tool activity', async () => {
    // CodeRabbit round 27: the tool step is followed by the dedicated
    // doubao_tool_activity frame, then the socket dies WITHOUT any error frame.
    // A non-stream caller (no onText/onThinking) never reports delivery, so
    // without the side-effect signal this bare transport failure would be
    // resent — re-running the tool. The plugin records the frame's signal and
    // marks the failure truncated.
    let retries = 0
    let caught: unknown
    try {
      await chat('GW_TOOL_THEN_RESET now', {
        callbacks: { onRetry: () => { retries += 1 } },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(retries).toBe(0)
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_TOOL_THEN_RESET now')
    expect(attempts).toHaveLength(1)
  })

  it('does not resend a gateway failure after confirmed delivery', async () => {
    // CodeRabbit round 16: a plain stream reset after a delivered reasoning
    // delta used to stay `transport: true`; the dispatch retry then sent the
    // turn twice and repeated visible output. Delivery must make every later
    // failure a non-retryable truncation.
    const thoughts: string[] = []
    let retries = 0
    let caught: unknown
    try {
      await chat('GW_DELIVER_THEN_RESET now', {
        callbacks: {
          onThinking: (delta) => { thoughts.push(delta); return true },
          onRetry: () => { retries += 1 },
        },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    const failure = caught as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
    expect(thoughts.join('')).toBe('visible-thought ')
    expect(retries).toBe(0)
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_DELIVER_THEN_RESET now')
    expect(attempts).toHaveLength(1)
  })

  it('model discovery converts gateway /v1/models into DiscoveredEntry-preserving models', async () => {
    const models = await refreshDiscovery({ force: true })
    const ids = models.map((m) => m.id)
    expect(ids).toContain('wk-key-1')
    expect(ids).toContain('0')
    expect(ids).not.toContain('gpt-4o') // aliases are not model presets
    const work = models.find((m) => m.id === 'wk-key-1')
    expect(work?.name).toBe('GLM 5.4')
    expect(work?.taskMode).toBe(true)
    expect(work?.reasoningOptions?.map((o) => o.level)).toEqual([3, 5, 7])
    const listCall = requests.find((r) => r.url.startsWith('/v1/models'))
    expect(listCall?.url).toContain('include_keys=1')
    expect(listCall?.headers.authorization).toBe(`Bearer ${TEST_KEY}`)
  })

  it('quota reads from the gateway raw payload and parses windows/plan', async () => {
    const quota = await fetchQuota({ force: true })
    expect(quota.error).toBeUndefined()
    expect(quota.plan).toBe('测试套餐')
    expect(quota.windows.length).toBe(2)
    const monthly = quota.windows.find((w) => w.type === 'monthly')
    expect(monthly?.usedPercent).toBe(40)
    expect(monthly?.totalAmount).toBe(1000)
    expect(monthly?.usedAmount).toBe(400)
    const incentive = quota.windows.find((w) => w.type === 'incentive')
    expect(incentive?.label).toBe('活动赠送额度')
    expect(requests.some((r) => r.url === '/v1/quota' && r.headers.authorization === `Bearer ${TEST_KEY}`)).toBe(true)
  })

  it('gateway helpers report failures cleanly', async () => {
    const raw = await gatewayQuotaFetch()
    expect(raw.ok).toBe(true)
    const listed = await gatewayListModels()
    expect(Array.isArray(listed)).toBe(true)
    if (Array.isArray(listed)) expect((listed[0] as { doubao_model_item_key?: string }).doubao_model_item_key).toBe('wk-key-1')
    // no API key configured → clear error, not an exception storm
    writeFileSync(join(home, 'doubao-gw.json'), JSON.stringify({ url: gatewayUrl, apiKey: '' }), 'utf8')
    invalidateGatewayConfig()
    const bad = await gatewayProbe()
    expect(bad.ok).toBe(false)
    expect(bad.detail).toMatch(/no API key|API key/)
  })
})

describe('shim end-to-end in gateway mode', () => {
  it('serves stateless chat turns from doubao-gw without any browser login', async () => {
    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const token = shim.token()
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
    const nonstream = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: '3', stream: false, messages: [{ role: 'user', content: 'shim-hello' }] }),
    })
    expect(nonstream.status).toBe(200)
    const body = await nonstream.json() as { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }> }
    expect(body.choices?.[0]?.message?.content).toContain('Hello')
    expect(body.choices?.[0]?.message?.reasoning_content).toBe('think more')

    const streaming = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: '3', stream: true, messages: [{ role: 'user', content: 'shim-stream' }] }),
    })
    expect(streaming.status).toBe(200)
    const sseText = await streaming.text()
    expect(sseText).toContain('Hel')
    expect(sseText).toContain('lo')
    expect(sseText).toContain('[DONE]')
    expect(sseText).toContain('"reasoning_content":"think "')

    // A multi-turn transcript is flattened and sent whole again every time: the gateway is
    // stateless (no conversation ids, no delta continuation) in gateway mode.
    const multi = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: '3', stream: false,
        messages: [
          { role: 'user', content: 'first-turn-marker' },
          { role: 'assistant', content: 'first-answer-marker' },
          { role: 'user', content: 'second-turn-marker' },
        ],
      }),
    })
    expect(multi.status).toBe(200)
    const calls = requests.filter((r) => r.url === '/v1/chat/completions')
    const lastPrompt = String(calls.at(-1)?.body?.messages?.[0]?.content ?? '')
    expect(lastPrompt).toContain('first-turn-marker')
    expect(lastPrompt).toContain('second-turn-marker')
    expect(calls.at(-1)?.headers['x-doubao-deep-think']).toBe('1')
  })

  it('retries a buffered quota-notice prefix that never reached the client', async () => {
    // CodeRabbit round 16: the shim reports onText false while the leading
    // prefix is still held by the quota-notice guard. A mid-stream reset then
    // stays retryable, onRetry clears the held prefix, and the second attempt
    // is the only text the client sees.
    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const token = shim.token()
    const streaming = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: '3', stream: true, messages: [{ role: 'user', content: 'GW_BUFFERED_NOTICE now' }] }),
    })
    expect(streaming.status).toBe(200)
    const body = await streaming.text()
    // CodeRabbit round 28: parse the SSE deltas and assert EXACTLY what the
    // client received. `toContain('Recovered')` also accepts a recovery path
    // that streams the text and then replays `result.text` in the completion
    // frame (`RecoveredRecovered`) while every other assertion still passes.
    const streamedContent = body.split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((data) => data !== '' && data !== '[DONE]')
      .map((data) => JSON.parse(data) as Record<string, any>)
      .map((frame) => frame.choices?.[0]?.delta?.content)
      .filter((value): value is string => typeof value === 'string')
      .join('')
    expect(streamedContent).toBe('Recovered')
    expect(body).not.toContain('本月额度已用完')
    const attempts = requests.filter((r) => r.body?.messages?.[0]?.content === 'GW_BUFFERED_NOTICE now')
    expect(attempts).toHaveLength(2)
  })
})
