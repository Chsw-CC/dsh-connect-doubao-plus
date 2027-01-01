/**
 * 工具模拟回合的「边写边发」。
 *
 * 模拟模式曾整轮静默：围栏要完整才能解析，于是连围栏前面的正文也一起扣到结束，
 * 用户对着空气等一整轮（实测 11.5s）。这里固定两条契约：
 *   1. 围栏之前的正文在上游还没结束时就到达客户端；
 *   2. 收尾只补差额，围栏前的正文不会因为「最后再发一次完整文本」而重复一遍。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { TOOL_FENCE_LANGUAGE } from '../src/doubao-tools.ts'
import { releaseText, remainderSeparator, unsentRemainder } from '../src/doubao-live-text.ts'

vi.mock('../src/doubao-profile.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-profile.ts')>()
  return { ...actual, listDoubaoProfiles: () => [], findDoubaoUserDataDir: () => undefined }
})

const realFetch = globalThis.fetch

const credentials: DoubaoCredentials = {
  ok: true,
  header: REQUIRED_COOKIE_NAMES.map((name) => `${name}=test`).join('; '),
  pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, 'test'])),
}

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const answers = (text: string): string =>
  frame('STREAM_CHUNK', {
    block_type: 10000,
    block_id: 'ans-1',
    parent_id: '',
    content: { text_block: { text } },
  })

describe('releaseText', () => {
  /** Feed a reply one delta at a time, the way the shim does. */
  const streamAll = (deltas: readonly string[]): { emitted: string; fenced: boolean } => {
    let pending = ''
    let emitted = ''
    let fenced = false
    for (const delta of deltas) {
      if (fenced) break
      const released = releaseText(pending + delta)
      emitted += released.emit
      pending = released.rest
      fenced = released.fenced
    }
    return { emitted, fenced }
  }

  it('holds a tail that could still become a fence opener', () => {
    const buffer = '我先读取一下文件。\n```dou'
    const released = releaseText(buffer)
    expect(released.fenced).toBe(false)
    expect(released.emit).toBe('')
    expect(released.emit + released.rest).toBe(buffer)
  })

  it('splits exactly in front of a complete opener', () => {
    const released = releaseText(`好的，先看代码。\n\`\`\`${TOOL_FENCE_LANGUAGE}\n{`)
    expect(released.fenced).toBe(true)
    expect(released.emit).toBe('好的，先看代码。\n')
    expect(released.rest).toBe(`\`\`\`${TOOL_FENCE_LANGUAGE}\n{`)
  })

  it('also withholds a json fence, which the fallback parser may consume', () => {
    const released = releaseText('先给结论：\n```json\n{"name":"read_file"}')
    expect(released.fenced).toBe(true)
    expect(released.emit).toBe('先给结论：\n')
  })

  it('streams ordinary code fences instead of freezing on them', () => {
    const full = '示例：\n```python\nprint(1)\n```\n以上。'
    const { emitted, fenced } = streamAll(['示例：\n', '```py', 'thon\nprint(1)', '\n```', '\n以上。'])
    expect(fenced).toBe(false)
    // 普通代码围栏按正文处理：已发部分 + 收尾差额 = 全文，一个字都不丢。
    expect(emitted + unsentRemainder(full, emitted)).toBe(full)
  })
})

describe('unsentRemainder', () => {
  it('returns the whole text when nothing was streamed', () => {
    expect(unsentRemainder('完整回答', '')).toBe('完整回答')
    expect(remainderSeparator('完整回答', '', false)).toBe('')
  })

  it('sends only the difference after live streaming', () => {
    expect(unsentRemainder('前言\n\n后记', '前言\n\n')).toBe('后记')
    expect(remainderSeparator('后记', '前言\n\n', true)).toBe('')
  })

  it('adds a break when the fence swallowed the newline', () => {
    expect(unsentRemainder('前言后记', '前言')).toBe('后记')
    expect(remainderSeparator('后记', '前言', true)).toBe('\n\n')
  })

  it('drops the tail trim instead of repeating text', () => {
    // 末尾 trim 让最终文本比已发内容短：宁可少发一个换行，也不再发一遍正文。
    expect(unsentRemainder('前言', '前言\n\n')).toBe('')
  })
})

describe('emulated turns stream their prose', () => {
    let shim: DoubaoShim | undefined

  afterEach(async () => {
    vi.unstubAllGlobals()
    await shim?.close()
    shim = undefined
  })

  it('forwards text before the fence while the upstream turn is still open', async () => {
    let upstream: ReadableStreamDefaultController<Uint8Array> | undefined
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) { upstream = controller },
    })
    const push = (text: string): void => upstream?.enqueue(encoder.encode(text))

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as RequestInfo | URL, init)
      if (url.includes('/quota/summary/')) {
        return new Response(JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/chat/completion')) {
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected fetch in test: ${url}`)
    }))

    shim = createDoubaoShim({ resolveCredentials: () => credentials, toolEmulation: () => true })
    const base = await shim.baseUrl()

    const prose = '我先读取一下 src/example.ts，确认现有实现，然后再动手修改。'
    const trailing = '已经改好了，改动如上。'
    const call = JSON.stringify({ name: 'read_file', arguments: { path: 'src/example.ts' } })

    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: '0',
        stream: true,
        tools: [{
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
        }],
        messages: [{ role: 'user', content: '把 src/example.ts 改一下' }],
      }),
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const parsed: Array<Record<string, any>> = []
    let buffer = ''
    const readOnce = async (): Promise<boolean> => {
      const chunk = await reader.read()
      if (chunk.done === true) return false
      buffer += decoder.decode(chunk.value, { stream: true })
      for (;;) {
        const end = buffer.indexOf('\n\n')
        if (end < 0) break
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue
          const data = line.slice('data:'.length).trim()
          if (data === '' || data === '[DONE]') continue
          parsed.push(JSON.parse(data) as Record<string, any>)
        }
      }
      return true
    }
    const contentSoFar = (): string => parsed
      .map((chunk) => chunk.choices?.[0]?.delta?.content)
      .filter((value): value is string => typeof value === 'string')
      .join('')

    // 只推正文，围栏与结束都还没到：此时客户端就该开始看到字。
    push(frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-live' } }))
    push(answers(prose))
    let deadline = Date.now() + 4000
    while (contentSoFar() === '' && Date.now() < deadline) {
      if (!(await readOnce())) break
    }
    expect(contentSoFar().length).toBeGreaterThan(0)
    // 扣住的尾部按 FENCE_HOLD_CHARS 计算，正文其余部分已经到达。
    expect(prose).toContain(contentSoFar())

    push(answers(`\n\`\`\`${TOOL_FENCE_LANGUAGE}\n${call}\n\`\`\`\n\n${trailing}`))
    push(frame('SSE_REPLY_END', { end_type: 1 }))
    upstream?.close()

    deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      if (!(await readOnce())) break
    }

    // 正文不重复：已发的前缀只出现一次，被扣住的尾巴和围栏后的正文补齐。
    const content = contentSoFar()
    // 正文只出现一次：围栏前的部分已经边到边发，收尾不能再整段重发一遍。
    expect(content.startsWith(prose)).toBe(true)
    expect(content.split(prose).length - 1).toBe(1)
    // 围栏之后的正文（以及被扣住的尾巴）在收尾时补上，一字不少。
    expect(content.trimEnd().endsWith(trailing)).toBe(true)
    expect(content.length).toBeLessThanOrEqual(prose.length + trailing.length + 4)
    const toolChunk = parsed.find((chunk) => Array.isArray(chunk.choices?.[0]?.delta?.tool_calls))
    expect(toolChunk?.choices[0].delta.tool_calls[0].function.name).toBe('read_file')
    expect(parsed.some((chunk) => chunk.choices?.[0]?.finish_reason === 'tool_calls')).toBe(true)
    expect(parsed.at(-1)?.usage).toBeDefined()
  }, 20_000)

  it('answers a fence-only turn with a single space so the bubble is not empty', async () => {
    let upstream: ReadableStreamDefaultController<Uint8Array> | undefined
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) { upstream = controller },
    })
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as RequestInfo | URL, init)
      if (url.includes('/quota/summary/')) {
        return new Response(JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/chat/completion')) {
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected fetch in test: ${url}`)
    }))

    shim = createDoubaoShim({ resolveCredentials: () => credentials, toolEmulation: () => true })
    const base = await shim.baseUrl()

    upstream?.enqueue(encoder.encode(frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-only' } })))
    upstream?.enqueue(encoder.encode(answers(
      `\`\`\`${TOOL_FENCE_LANGUAGE}\n${JSON.stringify({ name: 'read_file', arguments: { path: 'a.ts' } })}\n\`\`\``,
    )))
    upstream?.enqueue(encoder.encode(frame('SSE_REPLY_END', { end_type: 1 })))
    upstream?.close()

    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: '0',
        stream: true,
        tools: [{
          type: 'function',
          function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } },
        }],
        messages: [{ role: 'user', content: '读 a.ts' }],
      }),
    })
    const raw = await res.text()
    const chunks = raw.split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((data) => data !== '' && data !== '[DONE]')
      .map((data) => JSON.parse(data) as Record<string, any>)
    const content = chunks
      .map((chunk) => chunk.choices?.[0]?.delta?.content)
      .filter((value): value is string => typeof value === 'string')
      .join('')
    expect(content).toBe(' ')
  })

  /**
   * A continuation rejected as 710020202 is re-issued as a fresh conversation,
   * which is only safe while the client has seen no text. Live prose is therefore
   * gated on SSE_ACK (~120 ms): a rejected thread answers before the ack, and the
   * fallback keeps working; an accepted one starts streaming right after it.
   */
  it('holds prose until the thread acknowledges the turn', async () => {
    let upstream: ReadableStreamDefaultController<Uint8Array> | undefined
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) { upstream = controller },
    })
    const push = (text: string): void => upstream?.enqueue(encoder.encode(text))
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as RequestInfo | URL, init)
      if (url.includes('/quota/summary/')) {
        return new Response(JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/chat/completion')) {
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected fetch in test: ${url}`)
    }))

    shim = createDoubaoShim({ resolveCredentials: () => credentials, toolEmulation: () => true })
    const base = await shim.baseUrl()

    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: '0',
        stream: true,
        tools: [{
          type: 'function',
          function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } },
        }],
        messages: [{ role: 'user', content: '看下 a.ts' }],
      }),
    })
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const contentSoFar = (): string => buffer
      .split('\n\n')
      .filter(block => block.startsWith('data:'))
      .map(block => {
        const data = block.slice('data:'.length).trim()
        if (data === '' || data === '[DONE]') return ''
        try { return String((JSON.parse(data) as Record<string, any>).choices?.[0]?.delta?.content ?? '') } catch { return '' }
      })
      .join('')
    const pump = async (): Promise<void> => {
      const chunk = await reader.read()
      if (chunk.done !== true) buffer += decoder.decode(chunk.value, { stream: true })
    }

    const prose = '我先打开 a.ts 看一眼，然后再决定是否修改它。'
    push(answers(prose))
    // The role chunk is sent at request start, so "any data" is not the signal:
    // only visible CONTENT counts as having shown the client something.
    const contentArrives = (async (): Promise<'content'> => {
      while (contentSoFar() === '') await pump()
      return 'content'
    })()
    const raced = await Promise.race([
      contentArrives,
      new Promise<'idle'>(resolve => setTimeout(() => resolve('idle'), 300)),
    ])
    // No ack yet: the prose is held, exactly the state where a 710020202 can
    // still be answered by re-issuing the turn.
    expect(raced).toBe('idle')
    expect(contentSoFar()).toBe('')

    push(frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-ack', question_id: 'q-ack' } }))
    await contentArrives
    expect(contentSoFar().length).toBeGreaterThan(0)
    expect(prose).toContain(contentSoFar())

    push(frame('SSE_REPLY_END', { end_type: 1 }))
    upstream?.close()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done === true) break
      buffer += decoder.decode(chunk.value, { stream: true })
    }
    expect(contentSoFar()).toContain(prose.slice(0, 8))
  }, 20_000)

  it('clears buffered prose held by tool emulation before a task-mode fallback', async () => {
    // CodeRabbit round 18: the first direct attempt emits OLD before any ACK
    // while tool emulation holds it in pendingText (onText returns false).
    // A task-runtime error then plans the plain-chat fallback; switching the
    // plan must call onRetry so the recovery ACK cannot flush the abandoned
    // attempt's OLD text before the new answer.
    let chatCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as RequestInfo | URL, init)
      if (url.includes('/quota/summary/')) {
        return new Response(JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/chat/completion')) {
        chatCalls += 1
        if (chatCalls === 1) {
          return new Response(
            answers('OLD')
              + frame('STREAM_ERROR', { error_code: 710010702, error_msg: 'agent_err_real_answer' }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        return new Response(
          frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-fallback' }, query_list: [{ question_id: 'q-fallback' }] })
            + answers('NEW')
            + frame('SSE_REPLY_END', { end_type: 1 }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      throw new Error(`unexpected fetch in test: ${url}`)
    }))

    shim = createDoubaoShim({ resolveCredentials: () => credentials, toolEmulation: () => true })
    const base = await shim.baseUrl()
    const res = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: '5',
        stream: true,
        tools: [{
          type: 'function',
          function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } },
        }],
        messages: [{ role: 'user', content: '检查一下仓库状态' }],
      }),
    })
    expect(res.status).toBe(200)
    const raw = await res.text()
    const content = raw.split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((data) => data !== '' && data !== '[DONE]')
      .map((data) => JSON.parse(data) as Record<string, any>)
      .map((chunk) => chunk.choices?.[0]?.delta?.content)
      .filter((value): value is string => typeof value === 'string')
      .join('')
    expect(chatCalls).toBe(2)
    // CodeRabbit round 28: assert EXACTLY. `toContain('NEW')` also accepts a
    // fallback path that flushes the buffered text and then replays the final
    // result (`NEWNEW`) — the duplicated answer would reach the client while
    // every other assertion still passes.
    expect(content).toBe('NEW')
    expect(content).not.toContain('OLD')
  })
})
