/**
 * Silence watchdogs on the upstream stream.
 *
 * Measured 2026-11-29: one short turn in six sat 83 s before its first byte and
 * a long DeepSeek turn took 28 s to first token, both on a healthy session.
 * `fetch` has no receive timeout, so a stalled socket keeps `reader.read()`
 * pending forever and the turn never ends. These tests pin the two budgets:
 * first-event (nothing arrived yet) and idle (frames arrived, then quiet).
 */
import { describe, expect, it } from 'vitest'

import { consumeStream, DoubaoUpstreamError } from '../src/doubao-upstream.ts'

interface Controlled {
  response: Response
  push: (text: string) => void
  close: () => void
}

function controlled(initial: string[] = []): Controlled {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
      for (const text of initial) c.enqueue(encoder.encode(text))
    },
  })
  return {
    response: new Response(body, { status: 200 }),
    push: text => controller?.enqueue(encoder.encode(text)),
    close: () => { try { controller?.close() } catch { /* already cancelled */ } },
  }
}

async function withEnv<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('stream silence watchdog', () => {
  it('aborts a stream that never sends a byte', async () => {
    const stream = controlled()
    const started = Date.now()
    const error = await withEnv({ DSH_DOUBAO_FIRST_EVENT_MS: '60' }, () =>
      consumeStream(stream.response).then(
        () => null,
        (failure: unknown) => failure,
      ))
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    expect((error as DoubaoUpstreamError).kindHint).toBe('network')
    expect((error as DoubaoUpstreamError).message).toMatch(/没有回传任何数据/)
    expect(Date.now() - started).toBeLessThan(1_000)
    stream.close()
  })

  it('does not apply the first-event budget once frames have arrived', async () => {
    // One frame, then silence. With IDLE=5000 the turn must still be pending
    // 300 ms later -- if the watchdog reused the 60 ms first-event budget it
    // would have rejected by then.
    const stream = controlled(['data: {"foo":1}\n\n'])
    const run = withEnv({ DSH_DOUBAO_FIRST_EVENT_MS: '60', DSH_DOUBAO_IDLE_MS: '5000' }, () =>
      consumeStream(stream.response).then(() => 'resolved' as const, () => 'rejected' as const))
    const settled = await Promise.race([
      run,
      new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), 300)),
    ])
    expect(settled).toBe('pending')
    // A terminated turn needs its terminal frame; without SSE_REPLY_END the
    // consumer rightly reports a truncated answer.
    stream.push('event: SSE_REPLY_END\ndata: {}\n\n')
    stream.close()
    // Cleanup only: a turn with no text at all is rejected by the empty-reply
    // guard, which is a different (and correct) verdict than a watchdog trip.
    await run.catch(() => undefined)
  })

  it('leaves the stream alone when the budgets are disabled', async () => {
    const stream = controlled()
    const run = withEnv({ DSH_DOUBAO_FIRST_EVENT_MS: '0', DSH_DOUBAO_IDLE_MS: '0' }, () =>
      consumeStream(stream.response).then(() => 'resolved' as const, () => 'rejected' as const))
    const settled = await Promise.race([
      run,
      new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), 300)),
    ])
    expect(settled).toBe('pending')
    stream.push('event: SSE_REPLY_END\ndata: {}\n\n')
    stream.close()
    await run.catch(() => undefined)
  })
})
