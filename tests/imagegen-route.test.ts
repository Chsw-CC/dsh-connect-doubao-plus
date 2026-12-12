/**
 * The OpenAI-shaped image endpoint, over real HTTP.
 *
 * The chat half of this plugin has always been reachable only through pi-ai;
 * the images endpoint is the first route an EXTERNAL client is meant to use, so
 * its contract is pinned against a real listening socket rather than a faked
 * one: the bearer gate, the body cap, the content type, the closed-by-default
 * rule, and the exact `data[]` shape a client parses.
 *
 * The upstream turn and every picture download are stubbed. What is NOT stubbed
 * is the shim itself — bind, route dispatch, guards and JSON envelopes all run
 * for real, which is where the bugs that matter would be.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Credentials come from the test, never from this machine's Doubao app.
 *
 * `ok: true` with a fake header is enough: nothing in these cases reaches a
 * real endpoint, and a test that unsealed the developer's own session would be
 * both slow and wrong.
 */
vi.mock('../src/doubao-auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-auth.ts')>()
  return {
    ...actual,
    loadDoubaoCredentials: () => ({
      ok: true,
      header: 'sessionid=test; msToken=test',
      pairs: new Map([['sessionid', 'test'], ['msToken', 'test']]),
    }),
    clearCredentialCache: () => {},
    invalidateCredentialCache: () => {},
  }
})

/**
 * Quota reads are stubbed to a healthy account.
 *
 * Left real, every case would pay the quota gate's network deadline first — the
 * gate is designed to bound that wait, not to remove it — and the suite would
 * spend its timeouts on Doubao's quota endpoint instead of on the route under
 * test. `exhausted: false` is the only property the route reads.
 */
vi.mock('../src/doubao-quota.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-quota.ts')>()
  return {
    ...actual,
    fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    peekQuota: () => undefined,
  }
})

const chatMock = vi.fn()
vi.mock('../src/doubao-upstream.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-upstream.ts')>()
  return { ...actual, chat: (...args: unknown[]) => chatMock(...args) }
})

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-doubao-imagegen-'))
  // Redirect every `~/.dsh/...` path this plugin writes into the temp home.
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('HOME', home)
  chatMock.mockReset()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

/** Start a shim with the given switches, returning its origin and a closer. */
async function startShim(options: {
  token?: string | undefined
  port?: number | undefined
} = {}) {
  const { createDoubaoShim } = await import('../src/doubao-shim.ts')
  const shim = createDoubaoShim({
    toolEmulation: () => false,
    ...(options.port === undefined ? {} : { imagegenPort: () => options.port }),
    ...(options.token === undefined ? {} : { imagegenToken: () => options.token }),
  })
  const origin = await shim.baseUrl()
  return { shim, origin }
}

/** Post a body to the images route and parse whatever comes back. */
async function post(
  origin: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${origin}/v1/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: response.status, json: await response.json() as Record<string, unknown> }
}

describe('image endpoint: the closed-by-default rule', () => {
  it('does not exist at all until a token is configured', async () => {
    const { shim, origin } = await startShim()
    expect(shim.imagesEnabled()).toBe(false)
    const { status, json } = await post(origin, { prompt: 'a cat' })
    expect(status).toBe(404)
    // The envelope nests the sentence under `error.message` (OpenAI shape), so
    // reading `String(json.error)` gives "[object Object]".
    expect(String((json.error as { message?: unknown }).message)).toContain('未开启')
    // Nothing may reach upstream when the route is closed.
    expect(chatMock).not.toHaveBeenCalled()
    await shim.close()
  })

  it('reports itself as enabled once a token lands', async () => {
    const { shim } = await startShim({ token: 'tok' })
    expect(shim.imagesEnabled()).toBe(true)
    await shim.close()
  })
})

describe('image endpoint: OpenAI model discovery', () => {
  it('lists the image model for its bearer without accessing Doubao', async () => {
    const { createDoubaoShim } = await import('../src/doubao-shim.ts')
    const key = 'catalog-probe-key'
    let token: string | undefined = key
    const resolveCredentials = vi.fn(() => { throw new Error('model discovery should not resolve credentials') })
    const shim = createDoubaoShim({ imagegenToken: () => token, resolveCredentials })
    try {
      const origin = await shim.baseUrl()
      const modelsUrl = new URL('models', `${origin}/v1/`)
      const headers = { authorization: `Bearer ${key}` }
      const listing = await fetch(modelsUrl, { headers })
      expect(listing.status).toBe(200)
      expect(await listing.json()).toEqual({
        object: 'list',
        data: [{ id: 'image-gen', object: 'model', created: 0, owned_by: 'doubao' }],
      })
      expect((await fetch(modelsUrl)).status).toBe(401)
      expect((await fetch(modelsUrl, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
      expect((await fetch(`${origin}/healthz`, { headers })).status).toBe(401)

      token = undefined
      expect((await fetch(modelsUrl, { headers })).status).toBe(404)
      expect(resolveCredentials).not.toHaveBeenCalled()
      expect(chatMock).not.toHaveBeenCalled()
    } finally {
      await shim.close()
    }
  })
})

describe('image endpoint: the bearer gate', () => {
  it('refuses a missing, wrong, or scheme-less authorization', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    for (const headers of [
      {},
      { authorization: 'Bearer nope' },
      { authorization: 'secret-token' },
      { authorization: 'Basic secret-token' },
    ]) {
      const { status } = await post(origin, { prompt: 'a cat' }, headers)
      expect(status).toBe(401)
    }
    expect(chatMock).not.toHaveBeenCalled()
    await shim.close()
  })

  it('refuses a non-JSON content type even with the right bearer', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    const response = await fetch(`${origin}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', authorization: 'Bearer secret-token' },
      body: '{"prompt":"a cat"}',
    })
    expect(response.status).toBe(415)
    await shim.close()
  })

  it('refuses an oversized body with 413 instead of dropping the socket', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    /**
     * Built against the REAL ceiling (≈84 MiB: the multimodal budget), with the
     * body assembled as bytes so the test does not allocate it twice as UTF-16.
     *
     * This is the 1.0.2 fix re-pinned on a new route: an over-limit body used to
     * `req.destroy()` before the 413 was written, so the client saw a bare
     * `fetch failed` and read it as "the server died" instead of "too big".
     */
    const { MAX_INBOUND_BODY_BYTES } = await import('../src/doubao-image-input.ts')
    const prefix = Buffer.from('{"prompt":"')
    const suffix = Buffer.from('"}')
    const body = Buffer.concat([prefix, Buffer.alloc(MAX_INBOUND_BODY_BYTES, 0x78), suffix])

    const response = await fetch(`${origin}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
      body,
    })
    expect(response.status).toBe(413)
    // Still a real JSON answer: the connection survived the refusal.
    const detail = await response.json() as Record<string, unknown>
    expect(String((detail.error as { code?: unknown }).code)).toBe('payload_too_large')
    expect(chatMock).not.toHaveBeenCalled()
    await shim.close()
  }, 60_000)
})

describe('image endpoint: a real turn', () => {
  const chatResult = (overrides: Record<string, unknown> = {}) => ({
    text: '',
    thinking: false,
    images: [{ url: 'https://cdn.test/draw.png', width: 1024, height: 1024, taskId: 'task-1' }],
    ...overrides,
  })

  it('runs the imageGen skill and answers OpenAI data[]', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    chatMock.mockResolvedValue(chatResult())
    // The picture download is a separate fetch; only it is stubbed.
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith('https://cdn.test/')) {
        return new Response(new Uint8Array(PNG_1PX), { status: 200 })
      }
      return realFetch(url, init)
    }))

    const { status, json } = await post(
      origin,
      { prompt: '一只戴墨镜的柴犬', n: 1, size: '1024x1024', model: 'image-gen' },
      { authorization: 'Bearer secret-token' },
    )

    expect(status).toBe(200)
    const data = json.data as Array<Record<string, unknown>>
    expect(data).toHaveLength(1)
    expect(data[0]?.b64_json).toBe(PNG_1PX.toString('base64'))
    expect(data[0]?.mime_type).toBe('image/png')
    expect(data[0]?.url).toBe('https://cdn.test/draw.png')
    expect(data[0]?.width).toBe(1024)
    // The requested size is echoed but never claimed as applied: Doubao decides
    // the dimensions, and saying otherwise would be a plausible lie.
    expect(json.size).toBe('1024x1024')
    expect(json.size_applied).toBe(false)
    expect(json.model).toBe('image-gen')

    // The turn really did run under Doubao's image skill, on the carrier model.
    const [, upstreamOptions] = chatMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(chatMock.mock.calls[0]?.[0]).toBe('一只戴墨镜的柴犬')
    expect(upstreamOptions.skill).toBe('imageGen')
    expect(upstreamOptions.modelKey).toBe('0')
    await shim.close()
  })

  it('draws n times, serially', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    chatMock.mockResolvedValue(chatResult())
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith('https://cdn.test/')) {
        return new Response(new Uint8Array(PNG_1PX), { status: 200 })
      }
      return realFetch(url, init)
    }))

    const { status, json } = await post(
      origin,
      { prompt: 'a cat', n: 2 },
      { authorization: 'Bearer secret-token' },
    )
    expect(status).toBe(200)
    expect((json.data as unknown[])).toHaveLength(2)
    expect(chatMock).toHaveBeenCalledTimes(2)
    await shim.close()
  })

  it('stops requesting upstream turns once the first draw fills the batch', async () => {
    const token = 'image-test-key'
    const { shim, origin } = await startShim({ token })
    chatMock.mockResolvedValue(chatResult({ images: [
      { url: 'https://cdn.test/one.png', width: 1024, height: 1024 },
      { url: 'https://cdn.test/two.png', width: 1024, height: 1024 },
    ] }))
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith('https://cdn.test/')) return new Response(new Uint8Array(PNG_1PX))
      return realFetch(url, init)
    }))
    try {
      const { status, json } = await post(origin, { prompt: 'a cat', n: 2 }, { authorization: `Bearer ${token}` })
      expect(status).toBe(200)
      expect(json.data).toHaveLength(2)
      expect(chatMock).toHaveBeenCalledTimes(1)
    } finally {
      await shim.close()
    }
  })

  it('reports prose-instead-of-a-picture as an upstream failure, not an empty success', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    // Exactly what the plugin saw before the slim-prompt fix: Doubao answers in
    // words and draws nothing. A 200 with `data: []` would look like success.
    chatMock.mockResolvedValue(chatResult({ images: [], text: '我无法生成这张图片' }))

    const { status, json } = await post(origin, { prompt: 'a cat' }, { authorization: 'Bearer secret-token' })
    expect(status).toBe(502)
    expect(String((json.error as { message?: unknown }).message)).toContain('没有返回图片')
    await shim.close()
  })

  it('returns a request id and retry metadata in the native error envelope', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    const { DoubaoUpstreamError } = await import('../src/doubao-upstream.ts')
    chatMock.mockRejectedValue(new DoubaoUpstreamError(
      'risk challenge',
      710022004,
      true,
      { kind: 'rate_limited', retryAfterMs: 2_700 },
    ))

    const response = await fetch(origin + '/v1/images/generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
      body: JSON.stringify({ prompt: 'a cat' }),
    })
    const body = await response.json() as { error?: Record<string, unknown> }
    const requestId = response.headers.get('x-request-id')
    expect(response.status).toBe(429)
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(response.headers.get('retry-after')).toBe('3')
    expect(body.error).toMatchObject({
      type: 'RISK_CHALLENGE',
      code: 'RISK_CHALLENGE',
      retryable: false,
      retry_after_ms: 2_700,
      request_id: requestId,
    })
    await shim.close()
  })

  it('surfaces an upstream failure through the OpenAI error envelope', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    const { DoubaoUpstreamError } = await import('../src/doubao-upstream.ts')
    chatMock.mockRejectedValue(new DoubaoUpstreamError('model refused', 710022004, true))

    const { status, json } = await post(origin, { prompt: 'a cat' }, { authorization: 'Bearer secret-token' })
    expect(status).toBeGreaterThanOrEqual(400)
    expect(json.error).toBeDefined()
    await shim.close()
  })

  it('rejects an invalid body before spending any quota', async () => {
    const { shim, origin } = await startShim({ token: 'secret-token' })
    const { status } = await post(origin, { n: 2 }, { authorization: 'Bearer secret-token' })
    expect(status).toBe(400)
    expect(chatMock).not.toHaveBeenCalled()
    await shim.close()
  })
})

describe('image endpoint: the fixed port', () => {
  it('binds the requested loopback port', async () => {
    // Ask the OS for a free port, release it, then require the shim to take it:
    // a fixed port is the whole reason an external client can be configured.
    const { createServer } = await import('node:http')
    const probe = createServer()
    const free = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address()
        resolve(typeof address === 'object' && address !== null ? address.port : 0)
      })
    })
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    const { shim, origin } = await startShim({ token: 'secret-token', port: free })
    expect(origin).toBe(`http://127.0.0.1:${free}`)
    await shim.close()
  })

  it('falls back to an ephemeral port when the preferred one is taken', async () => {
    const { createServer } = await import('node:http')
    const blocker = createServer()
    const busy = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => {
        const address = blocker.address()
        resolve(typeof address === 'object' && address !== null ? address.port : 0)
      })
    })

    // The chat provider must still start: a busy port is not a fatal error.
    const { shim, origin } = await startShim({ token: 'secret-token', port: busy })
    expect(origin).not.toBe(`http://127.0.0.1:${busy}`)
    expect(origin.startsWith('http://127.0.0.1:')).toBe(true)

    await shim.close()
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  })
})
