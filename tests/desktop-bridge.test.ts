import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  enabled: true,
  calls: [] as Array<{ prompt: string; options: Record<string, unknown> }>,
  draws: [] as Array<{ prompt: string; options: Record<string, unknown> }>,
  nextRead: {
    text: 'desktop reply',
    reasoning: '',
    id: 'desktop-msg-1',
    images: [] as string[],
    sends: 1,
    acts: [] as string[],
    mode: '云电脑',
    runtime: 'cloud',
    reply: true,
    finished: true,
    error: '',
  },
  nextDraw: { images: [{ url: 'https://example.test/drawn.png' }], text: '' },
  /**
   * Runs at the start of every mocked desktop call.
   *
   * The channel-snapshot test needs to flip the switch AFTER the shim has
   * admitted the turn but BEFORE the upstream dispatches, which is only possible
   * from inside the call.
   */
  onCall: undefined as (() => void) | undefined,
}))

vi.mock('../src/doubao-desktop.ts', () => ({
  desktopBridgeEnabled: () => harness.enabled,
  DesktopBridgeError: class DesktopBridgeError extends Error {
    code: string
    status?: number
    retryAfterMs?: number
    constructor(message: string, code: string, status?: number, retryAfterMs?: number) {
      super(message)
      this.code = code
      this.status = status
      this.retryAfterMs = retryAfterMs
    }
  },
  desktopChat: async (prompt: string, options: Record<string, unknown> = {}) => {
    harness.onCall?.()
    harness.calls.push({ prompt, options })
    const update = options.onUpdate as ((read: typeof harness.nextRead) => void) | undefined
    update?.(harness.nextRead)
    return { ...harness.nextRead, images: [...harness.nextRead.images] }
  },
  desktopDraw: async (prompt: string, options: Record<string, unknown> = {}) => {
    harness.onCall?.()
    harness.draws.push({ prompt, options })
    return { images: [...harness.nextDraw.images], text: harness.nextDraw.text }
  },
}))

import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { chat as upstreamChat } from '../src/doubao-upstream.ts'

const realFetch = globalThis.fetch
let home = ''
let shim: DoubaoShim | undefined
let savedHome: string | undefined
let savedProfile: string | undefined

beforeEach(() => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  home = mkdtempSync(join(tmpdir(), 'doubao-desktop-bridge-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  harness.enabled = true
  harness.calls = []
  harness.draws = []
  harness.onCall = undefined
  harness.nextRead = {
    text: 'desktop reply', reasoning: '', id: 'desktop-msg-1', images: [],
    sends: 1, acts: [], mode: '云电脑', runtime: 'cloud', reply: true, finished: true, error: '',
  }
  harness.nextDraw = { images: [{ url: 'https://example.test/drawn.png' }], text: '' }
})

afterEach(async () => {
  await shim?.close()
  shim = undefined
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedProfile
})

async function turn(base: string, token: string, body: unknown): Promise<Response> {
  return realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
}

describe('desktop bridge is a full Plus egress', () => {
  it('serves chat without Plus QR cookies and keeps the full transcript', async () => {
    shim = createDoubaoShim({
      resolveCredentials: () => { throw new Error('desktop bridge must not read Plus cookies') },
    })
    const base = await shim.baseUrl()
    const firstMessages = [{ role: 'user', content: 'first question' }]
    const first = await turn(base, shim.token(), { model: '9', stream: false, messages: firstMessages })
    expect(first.status).toBe(200)
    const firstBody = await first.json() as { choices: Array<{ message: { content: string } }> }
    expect(firstBody.choices[0]?.message.content).toContain('desktop reply')
    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.prompt).toContain('first question')
    expect(harness.calls[0]?.options.model).toBe('自动')

    const second = await turn(base, shim.token(), {
      model: '9',
      stream: false,
      messages: [
        ...firstMessages,
        { role: 'assistant', content: 'desktop reply' },
        { role: 'user', content: 'follow up question' },
      ],
    })
    expect(second.status).toBe(200)
    await second.text()
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.prompt).toContain('first question')
    expect(harness.calls[1]?.prompt).toContain('desktop reply')
    expect(harness.calls[1]?.prompt).toContain('follow up question')
  })

  it('streams desktop deltas and parses Plus tool emulation', async () => {
    harness.nextRead = {
      text: '先查询。\n```doubao-tool\n{"name":"lookup","arguments":{"x":1}}\n```',
      reasoning: '',
      id: 'desktop-tool', images: [], sends: 1, acts: [], mode: '云电脑',
      runtime: 'cloud', reply: true, finished: true, error: '',
    }
    shim = createDoubaoShim({
      resolveCredentials: () => { throw new Error('desktop bridge must not read Plus cookies') },
    })
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token(), {
      model: '3',
      stream: true,
      messages: [{ role: 'user', content: 'look it up' }],
      tools: [{ type: 'function', function: { name: 'lookup', description: 'look up a key', parameters: { type: 'object', properties: { x: { type: 'number' } } } } }],
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('"tool_calls"')
    expect(text).toContain('"name":"lookup"')
    expect(harness.calls[0]?.prompt).toContain('lookup')
  })

  it('streams plain desktop prose without duplicating it', async () => {
    harness.nextRead = {
      text: '桌面流式回复', reasoning: '先想一想', id: 'desktop-stream',
      images: [], sends: 1, acts: [], mode: '云电脑', runtime: 'cloud',
      reply: true, finished: true, error: '',
    }
    shim = createDoubaoShim({
      resolveCredentials: () => { throw new Error('desktop bridge must not read Plus cookies') },
    })
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token(), {
      model: '9', stream: true, messages: [{ role: 'user', content: '你好' }],
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text.split('桌面流式回复').length - 1).toBe(1)
    expect(text).toContain('先想一想')
    expect(text).toContain('"finish_reason":"stop"')
  })

  it('routes image generation through the desktop draw channel', async () => {
    shim = createDoubaoShim({
      resolveCredentials: () => { throw new Error('desktop bridge must not read Plus cookies') },
    })
    const base = await shim.baseUrl()
    const result = await upstreamChat('画一只猫', {
      modelKey: '3',
      skill: 'imageGen',
      deepThink: false,
      credentials: { ok: true, header: 'desktop-bridge', pairs: new Map() },
    })
    expect(result.images).toEqual([{ url: 'https://example.test/drawn.png' }])
    expect(harness.draws).toHaveLength(1)
    expect(harness.draws[0]?.prompt).toBe('画一只猫')
    void base
  })

  it('serves the OpenAI images endpoint from the desktop Draw channel', async () => {
    shim = createDoubaoShim({
      resolveCredentials: () => { throw new Error('desktop bridge must not read Plus cookies') },
      imagegenToken: () => 'desktop-test-token',
    })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=', 'base64')
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input).startsWith('https://example.test/')) {
        return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      throw new Error(`unexpected network fetch: ${String(input)}`)
    }))
    const base = await shim.baseUrl()
    const res = await realFetch(`${base}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer desktop-test-token' },
      body: JSON.stringify({ prompt: '画一只猫', n: 1, model: 'image-gen' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { data: Array<{ b64_json?: string; mime_type?: string }> }
    expect(body.data).toHaveLength(1)
    expect(body.data[0]?.b64_json).toBe(png.toString('base64'))
    expect(harness.draws).toHaveLength(1)
    expect(harness.draws[0]?.prompt).toContain('画一只猫')
  })

  it('rejects inbound image attachments instead of silently sending text only', async () => {
    shim = createDoubaoShim({
      resolveCredentials: () => { throw new Error('desktop bridge must not read Plus cookies') },
    })
    const base = await shim.baseUrl()
    const res = await turn(base, shim.token(), {
      model: '3',
      stream: false,
      messages: [{ role: 'user', content: [
        { type: 'text', text: '看看这张图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ] }],
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('只接收文本')
    expect(harness.calls).toHaveLength(0)
  })

  it('keeps the channel a turn was admitted under, even if the switch flips', async () => {
    shim = createDoubaoShim({
      resolveCredentials: () => { throw new Error('desktop bridge must not read Plus cookies') },
    })
    const base = await shim.baseUrl()
    // The flip happens INSIDE the desktop call: the shim has already picked the
    // synthetic desktop credentials, and the upstream is about to dispatch. That
    // is the exact window the bug lived in — re-reading the switch there sent
    // those credentials into the cookie check, reported `session_dead` for a
    // healthy account, and the error path cleared its sealed copy.
    let flippedInsideCall = false
    harness.onCall = () => {
      if (flippedInsideCall) return
      flippedInsideCall = true
      harness.enabled = false
    }
    const res = await turn(base, shim.token(), {
      model: '9', stream: false, messages: [{ role: 'user', content: 'race' }],
    })
    expect(flippedInsideCall).toBe(true)
    // A 200 proves dispatch used the snapshot: re-deciding mid-flight would have
    // fallen through to the cookie check and failed the turn.
    expect(res.status).toBe(200)
    await res.text()
    expect(harness.calls.length).toBe(1)
  })
})
