/**
 * Failover across the account pool, end to end through the real shim.
 *
 * Measured 2026-11-26: a pool member answered normally while the active
 * account's session had expired. Before this rule a dead session failed the
 * turn outright and left the healthy member idle, because the retry only
 * rotated on spent quota.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  invalidateAccountCredentialCache,
  registerLoggedInAccount,
  resetAccountsCache,
  setAccountPool,
  setActiveAccount,
} from '../src/doubao-accounts.ts'
import { markAccountUnhealthy, resetRotationState } from '../src/doubao-rotation.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'

/**
 * The test stubs `fetch` to stand in for the upstream, but the shim itself is a
 * real HTTP server — talking to it must bypass the stub or the request never
 * leaves the test.
 */
const realFetch = globalThis.fetch

/** Must match `accountCircuitKey` in doubao-upstream.ts. */
const circuitKeyOf = (sessionId: string): string =>
  createHash('sha256').update(sessionId).digest('hex').slice(0, 16)

const SESSION_A = new Map<string, string>([
  ['sessionid', 'a-session'],
  ['sessionid_ss', 'a-session-ss'],
  ['sid_tt', 'a-sid'],
  ['uid_tt', 'a-uid'],
  ['sid_guard', 'a|1700000000|2592000|"x"'],
  ['ttwid', 'a-ttwid'],
])

const SESSION_B = new Map<string, string>([
  ['sessionid', 'b-session'],
  ['sessionid_ss', 'b-session-ss'],
  ['sid_tt', 'b-sid'],
  ['uid_tt', 'b-uid'],
  ['sid_guard', 'b|1700000000|2592000|"x"'],
  ['ttwid', 'b-ttwid'],
])

let home = ''
let shim: DoubaoShim | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'doubao-failover-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.DSH_DOUBAO_RISK_STATE_PATH = join(home, 'circuit.json')
  process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
  process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
  delete process.env.DSH_DOUBAO_TASK
  delete process.env.DSH_DOUBAO_BROWSER_RELAY
  resetAccountsCache()
  invalidateAccountCredentialCache()
  resetRotationState()
})

afterEach(async () => {
  await shim?.close()
  shim = undefined
  vi.unstubAllGlobals()
  resetRotationState()
  resetAccountsCache()
  invalidateAccountCredentialCache()
  rmSync(home, { recursive: true, force: true })
  for (const key of [
    'HOME', 'USERPROFILE', 'DSH_DOUBAO_RISK_STATE_PATH', 'DSH_DOUBAO_RISK_COOLDOWN_MS',
    'DSH_DOUBAO_MIN_INTERVAL_MS', 'DSH_DOUBAO_TASK', 'DSH_DOUBAO_BROWSER_RELAY',
  ]) delete process.env[key]
})

function answer(text: string): Response {
  const frame = (event: string, data: unknown): string =>
    `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  return new Response(
    frame('SSE_ACK', { ack_client_meta: { conversation_id: 'c1' } })
    + frame('STREAM_CHUNK', { content: { content_block: [{ block_type: 10000, content: { text_block: { text } } }] } })
    + frame('SSE_REPLY_END', {}),
    { status: 200 },
  )
}

/** The account a request belongs to, read from its session cookie. */
function accountOf(init?: RequestInit): 'a' | 'b' {
  const cookie = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '')
  return cookie.includes('b-session') ? 'b' : 'a'
}

async function registerPool(): Promise<{ first: string; second: string }> {
  // Identity lookup is the only network edge here; keep it offline.
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: { name: 'n', user_id_str: 'u' } }),
  } as Response)))
  const first = await registerLoggedInAccount(SESSION_A)
  const second = await registerLoggedInAccount(SESSION_B)
  vi.unstubAllGlobals()
  // Candidates collapse to the active account unless the pool is switched on,
  // so failover is unreachable without this.
  const enabled = setAccountPool({ ids: [first.id ?? '', second.id ?? ''], autoSwitch: true })
  expect(enabled.ok).toBe(true)
  return { first: first.id ?? '', second: second.id ?? '' }
}

/** One account, automatic switching on: the pool has nowhere to route around. */
async function registerSolo(): Promise<string> {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: { name: 'n', user_id_str: 'u' } }),
  } as Response)))
  const only = await registerLoggedInAccount(SESSION_A)
  vi.unstubAllGlobals()
  const id = only.id ?? ''
  expect(setAccountPool({ ids: [id], autoSwitch: true }).ok).toBe(true)
  return id
}

async function turn(base: string, token: string): Promise<Response> {
  return realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: '3', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  })
}

describe('pool failover', () => {
  it('serves the turn on another account when the first session is dead', async () => {
    await registerPool()
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const who = accountOf(init)
      seen.push(who)
      // A 401 is about the ACCOUNT's cookie jar, not the request.
      return who === 'a' ? new Response('denied', { status: 401 }) : answer('from-b')
    }))

    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token())
    const body = await res.text()

    // The healthy member answered instead of the turn failing on a dead session.
    expect(seen).toContain('b')
    expect(body).toContain('from-b')
  })

  it('does not rotate for a failure every account would hit', async () => {
    await registerPool()
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push(accountOf(init))
      // An oversized body is the host's cue to compact, not an account fault.
      return new Response(
        'id: 1\nevent: STREAM_ERROR\ndata: ' + JSON.stringify({ error_code: 710020202, error_msg: 'common invalid param' }) + '\n\n',
        { status: 200 },
      )
    }))

    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    await turn(base, shim.token())

    // The newest account is the active one, so the assertion is not "which id"
    // but "did the turn stay on ONE account". Retrying elsewhere would spend a
    // second account's quota on a wall every account hits identically.
    expect(new Set(seen).size).toBe(1)
  })

  it('stops a failed-over turn with the credential that actually opened it', async () => {
    const pool = await registerPool()
    // Risk failover must not migrate the persisted default. That makes the
    // active account (A) differ from the account serving the live turn (B).
    expect(setActiveAccount(pool.first).ok).toBe(true)
    const stops: Array<{ cookie: string; body: Record<string, any> }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/quota/summary/')) {
        return new Response(JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/im/message/break_stream_msg')) {
        stops.push({
          cookie: String((init?.headers as Record<string, string> | undefined)?.cookie ?? ''),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, any>,
        })
        return new Response(JSON.stringify({ status_code: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/chat/completion')) {
        if (accountOf(init) === 'a') {
          return new Response(
            'id: 1\nevent: STREAM_ERROR\ndata: ' + JSON.stringify({
              error_code: 710022004,
              error_msg: 'verify required',
              extra: { decision: { type: 'verify', subtype: 'slide' } },
            }) + '\n\n',
            { status: 200 },
          )
        }
        const encoder = new TextEncoder()
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              'id: 1\nevent: SSE_ACK\ndata: ' + JSON.stringify({
                ack_client_meta: { conversation_id: 'conv-b' },
                query_list: [{ question_id: 'question-b' }],
              }) + '\n\n'
              + 'id: 2\nevent: STREAM_CHUNK\ndata: ' + JSON.stringify({
                block_type: 10000,
                block_id: 'b-text',
                content: { text_block: { text: 'from-b' } },
              }) + '\n\n',
            ))
            init?.signal?.addEventListener('abort', () => {
              try { controller.error(new Error('aborted')) } catch { /* already closed */ }
            }, { once: true })
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected fetch url: ${url}`)
    }))

    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const controller = new AbortController()
    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: '3', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
      signal: controller.signal,
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let seen = ''
    while (!seen.includes('from-b')) {
      const chunk = await reader.read()
      if (chunk.done) break
      seen += decoder.decode(chunk.value, { stream: true })
    }
    expect(seen).toContain('from-b')
    controller.abort()
    for (let i = 0; i < 100 && stops.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    expect(stops).toHaveLength(1)
    expect(stops[0]?.cookie).toContain('b-session')
    expect(stops[0]?.cookie).not.toContain('a-session')
    expect(stops[0]?.body.uplink_body.break_stream_msg_uplink_body).toMatchObject({
      conversation_id: 'conv-b',
      reply_msg_id: 'question-b',
    })
  }, 15_000)
})

describe('thread portability', () => {
  it('does not carry one account\'s conversation id onto another', async () => {
    await registerPool()
    const bodies: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const who = accountOf(init)
      bodies.push(String(init?.body ?? ''))
      if (who === 'a') {
        // Hand back a thread id BEFORE failing, so the retry has one to inherit
        // if nothing drops it.
        return new Response('id: 1\nevent: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"c-a"}}\n\n',
          { status: 200 })
      }
      return answer('from-b')
    }))

    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token())
    const body = await res.text()

    expect(body).toContain('from-b')
    // A conversation id is issued to ONE account. Replaying it upstream lands in
    // a thread that account never opened, or is rejected outright — either way
    // the turn is lost after a switch that should have saved it.
    //
    // Matched by VALUE, never as a bare substring. The body also carries a
    // generated `local_conversation_id` UUID, and a UUID containing `c-a`
    // (`…4e1c-a9ec…`) made this assertion fail on a turn that leaked nothing —
    // roughly one run in sixty, which is a red gate nobody can trust.
    expect(conversationIds(bodies[1] ?? '')).not.toContain('c-a')
    // A non-JSON body would collect nothing above, so keep a guard that cannot
    // collide with a UUID: the leaked value as a whole quoted string.
    expect(bodies[1] ?? '').not.toContain('"c-a"')
  })
})

/** Every `*conversation_id` value anywhere in a request body, parsed by key. */
function conversationIds(body: string): string[] {
  const found: string[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry)
      return
    }
    if (typeof value !== 'object' || value === null) return
    for (const [key, entry] of Object.entries(value)) {
      if (key.endsWith('conversation_id') && typeof entry === 'string') found.push(entry)
      walk(entry)
    }
  }
  try {
    walk(JSON.parse(body))
  } catch {
    // Not JSON — the quoted-value guard above covers this case.
  }
  return found
}

describe('a pool of one', () => {
  it('still serves the turn while its only account is cooling', async () => {
    const id = await registerSolo()
    // A risk challenge a minute ago must not turn into a refusal now: cooling is
    // a routing preference, and this pool has nothing to route to.
    markAccountUnhealthy(id, 'rate_limited')

    vi.stubGlobal('fetch', vi.fn(async () => answer('from-solo')))

    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token())
    const body = await res.text()

    expect(body).toContain('from-solo')
    expect(body).not.toContain('quota')
  })

  it('clears the cooldown once the account answers', async () => {
    const id = await registerSolo()
    markAccountUnhealthy(id, 'rate_limited')
    const { isAccountCooling } = await import('../src/doubao-rotation.ts')

    vi.stubGlobal('fetch', vi.fn(async () => answer('ok')))

    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    await turn(base, shim.token())

    // A completed turn is proof the account works.
    expect(isAccountCooling(id)).toBe(false)
  })
})
describe('risk cooldown scope', () => {
  it('serves the next turn from a healthy account while another is cooling', async () => {
    // The breaker used to be ONE global record, so a slider on A answered
    // RISK_CHALLENGE for the whole pool without sending a single request --
    // the exact thing the pool exists to avoid. Scoped per account, B serves.
    const pool = await registerPool()
    expect(setActiveAccount(pool.first).ok).toBe(true)
    writeFileSync(
      join(home, 'circuit.json'),
      JSON.stringify({ accounts: { [circuitKeyOf('a-session')]: { until: Date.now() + 5 * 60_000, strikes: 1 } } }),
      'utf8',
    )
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/quota/')) {
        return new Response(JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }), { status: 200 })
      }
      const who = accountOf(init)
      seen.push(who)
      return answer(`from-${who}`)
    }))

    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token())
    const body = await res.text()

    expect(seen).toEqual(['b'])
    expect(body).toContain('from-b')
    expect(body).not.toContain('RISK_CHALLENGE')
  })
})

describe('conversation account affinity', () => {
  async function registerDistinctPool(): Promise<{ first: string; second: string }> {
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const cookie = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '')
      const a = cookie.includes('a-session')
      return {
        ok: true,
        json: async () => ({ data: { name: a ? 'Alice' : 'Bob', user_id_str: a ? 'uid-a' : 'uid-b' } }),
      } as Response
    }))
    const first = await registerLoggedInAccount(SESSION_A)
    const second = await registerLoggedInAccount(SESSION_B)
    vi.unstubAllGlobals()
    expect(setAccountPool({ ids: [first.id ?? '', second.id ?? ''], autoSwitch: true }).ok).toBe(true)
    return { first: first.id ?? '', second: second.id ?? '' }
  }

  it('keeps a continuing conversation on the account that served it last', async () => {
    const pool = await registerDistinctPool()
    expect(setActiveAccount(pool.first).ok).toBe(true)
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/quota/')) {
        return new Response(JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }), { status: 200 })
      }
      seen.push(accountOf(init))
      return answer('from-' + accountOf(init))
    }))

    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const token = shim.token()
    const ask = (messages: unknown[]) => realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: '3', stream: true, messages }),
    })
    const first = [{ role: 'user', content: 'hello' }]
    expect(await (await ask(first)).text()).toContain('from-a')
    // The user moves the active account to another pool member: the next turn
    // of this same conversation must still return to the account that holds
    // its conversation id, not start over where the roster head points.
    expect(setActiveAccount(pool.second).ok).toBe(true)
    const grown = [...first, { role: 'assistant', content: 'from-a' }, { role: 'user', content: 'hello again' }]
    expect(await (await ask(grown)).text()).toContain('from-a')
    expect(seen).toEqual(['a', 'a'])
  })

  it('remembers the account that actually served after a mid-turn switch', async () => {
    const pool = await registerDistinctPool()
    expect(setActiveAccount(pool.first).ok).toBe(true)
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/quota/')) {
        return new Response(JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }), { status: 200 })
      }
      if (accountOf(init) === 'a') {
        return new Response(
          'id: 1\nevent: STREAM_ERROR\ndata: ' + JSON.stringify({
            error_code: 710022004,
            error_msg: 'verify required',
            extra: { decision: { type: 'verify', subtype: 'slide' } },
          }) + '\n\n',
          { status: 200 },
        )
      }
      return answer('from-b')
    }))
    shim = createDoubaoShim()
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token())
    expect(await res.text()).toContain('from-b')

    await shim.close()
    const file = JSON.parse(readFileSync(join(home, '.dsh', 'doubao-conversation-bindings.json'), 'utf8')) as {
      bindings: Array<{ accountId?: string }>
    }
    expect(file.bindings).toHaveLength(1)
    expect(file.bindings[0]?.accountId).toBe(pool.second)
  })
})
