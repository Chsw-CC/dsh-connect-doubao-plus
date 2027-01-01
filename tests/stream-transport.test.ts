/**
 * Stream transport contract.
 *
 * These pin the layer that was split out of `doubao-upstream.ts`. They are
 * deliberately protocol-free: nothing here knows what `STREAM_CHUNK` means, only
 * that a three-line frame is a frame, that a tail without a trailing blank line
 * is still delivered, and that a silent socket becomes an error rather than a
 * hang.
 */
import { describe, expect, it } from 'vitest'

import {
  parseFrames,
  readFrames,
  settleStream,
  MAX_STREAM_PARSE_BYTES,
  MAX_STREAM_FRAME_LINES,
  StreamParseOverflowError,
  StreamSilenceError,
} from '../src/doubao-stream.ts'

function frame(event: string, data: string): string {
  return `id: 1\nevent: ${event}\ndata: ${data}\n\n`
}

describe('parseFrames', () => {
  it('parses the three-line frame shape Doubao sends', () => {
    const { frames, rest } = parseFrames(frame('STREAM_CHUNK', '{"a":1}'))
    expect(rest).toBe('')
    expect(frames).toHaveLength(1)
    expect(frames[0]?.event).toBe('STREAM_CHUNK')
    expect(frames[0]?.data).toBe('{"a":1}')
  })

  it('handles CRLF bodies identically to LF', () => {
    const crlf = 'id: 7\r\nevent: SSE_ACK\r\ndata: {}\r\n\r\n'
    const { frames } = parseFrames(crlf)
    expect(frames).toHaveLength(1)
    expect(frames[0]?.id).toBe('7')
    // The carriage return must not survive into the payload, or JSON.parse
    // fails on every frame of a CRLF stream.
    expect(frames[0]?.data).toBe('{}')
  })

  it('keeps an incomplete frame in rest instead of dropping it', () => {
    const { frames, rest } = parseFrames(frame('SSE_ACK', '{}') + 'event: STREAM_C')
    expect(frames).toHaveLength(1)
    expect(rest).toBe('event: STREAM_C')
  })

  it('resumes a frame split across chunks', () => {
    const first = parseFrames('event: STREAM_CHUNK\ndata: {"x":')
    expect(first.frames).toHaveLength(0)
    const second = parseFrames(first.rest + '2}\n\n')
    expect(second.frames[0]?.data).toBe('{"x":2}')
  })

  it('skips keep-alive comments and blank padding', () => {
    const { frames } = parseFrames(': keep-alive\n\n\n' + frame('SSE_ACK', '{}'))
    expect(frames).toHaveLength(1)
    expect(frames[0]?.event).toBe('SSE_ACK')
  })

  it('joins multi-line data with newlines', () => {
    const { frames } = parseFrames('event: X\ndata: one\ndata: two\n\n')
    expect(frames[0]?.data).toBe('one\ntwo')
  })
})

function controlled(): {
  reader: ReadableStreamDefaultReader<Uint8Array>
  push: (text: string) => void
  close: () => void
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  return {
    reader: body.getReader(),
    push: (text) => controller?.enqueue(encoder.encode(text)),
    close: () => {
      try {
        controller?.close()
      } catch {
        /* already cancelled */
      }
    },
  }
}

describe('readFrames', () => {
  it('yields every frame and flushes a tail with no trailing blank line', async () => {
    const stream = controlled()
    const collected: string[] = []
    const run = (async () => {
      for await (const f of readFrames(stream.reader, { firstEventMs: 0, idleMs: 0 })) {
        collected.push(f.event ?? '')
      }
    })()
    stream.push(frame('SSE_ACK', '{}'))
    // Last frame arrives WITHOUT its terminating blank line, then the socket
    // closes. It is still a real frame and must not be dropped.
    stream.push('event: SSE_REPLY_END\ndata: {}')
    stream.close()
    await run
    expect(collected).toEqual(['SSE_ACK', 'SSE_REPLY_END'])
  })

  it('preserves split UTF-8, CRLF, data lines and the final unterminated frame', async () => {
    const text = ': keepalive\r\n\r\nid: 7\r\nevent: CHUNK\r\ndata: 你好\r\ndata: 🐋\r\n\r\nevent: END\r\ndata: {}'
    const bytes = new TextEncoder().encode(text)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 1) {
          controller.enqueue(bytes.subarray(offset, offset + 1))
        }
        controller.close()
      },
    })
    const frames = []
    for await (const frame of readFrames(body.getReader(), { firstEventMs: 0, idleMs: 0 })) {
      frames.push(frame)
    }
    expect(frames).toEqual([
      { id: '7', event: 'CHUNK', data: '你好\n🐋' },
      { event: 'END', data: '{}' },
    ])
  })

  it('raises StreamSilenceError when the socket goes quiet', async () => {
    const stream = controlled()
    const started = Date.now()
    const failure = await (async () => {
      try {
        for await (const _ of readFrames(stream.reader, { firstEventMs: 40, idleMs: 40 })) {
          // no frames are pushed
        }
        return null
      } catch (error) {
        return error
      }
    })()
    expect(failure).toBeInstanceOf(StreamSilenceError)
    expect((failure as StreamSilenceError).retryable).toBe(true)
    expect((failure as StreamSilenceError).message).toMatch(/没有回传任何数据/)
    expect(Date.now() - started).toBeLessThan(4_000)
  })

  it('switches from the first-event budget to the idle budget after a frame', async () => {
    const stream = controlled()
    const collected: string[] = []
    const run = (async () => {
      for await (const f of readFrames(stream.reader, { firstEventMs: 5, idleMs: 400 })) {
        collected.push(f.event ?? '')
      }
    })()
    stream.push(frame('SSE_ACK', '{}'))
    // Far beyond the first-event budget: if the watchdog did not switch to the
    // idle budget this would abort a stream that is merely thinking.
    await new Promise((resolve) => setTimeout(resolve, 120))
    stream.push(frame('STREAM_CHUNK', '{}'))
    stream.close()
    await run
    expect(collected).toEqual(['SSE_ACK', 'STREAM_CHUNK'])
  })

  it('switches to the idle budget on a comment-only first chunk', async () => {
    // A `: keepalive` comment is not a frame, but it proves the socket is
    // alive: a heartbeat-only opening must not be aborted by the shorter
    // first-event budget (CodeRabbit review, 2026-12-28).
    const stream = controlled()
    const collected: string[] = []
    const run = (async () => {
      for await (const f of readFrames(stream.reader, { firstEventMs: 5, idleMs: 400 })) {
        collected.push(f.event ?? '')
      }
    })()
    stream.push(': keepalive\n\n')
    // Far beyond the first-event budget: the comment already switched the
    // budget to idle, so no abort happens and the frame still arrives.
    await new Promise((resolve) => setTimeout(resolve, 120))
    stream.push(frame('SSE_ACK', '{}'))
    stream.close()
    await run
    expect(collected).toEqual(['SSE_ACK'])
  })

  it('throws StreamParseOverflowError when an incomplete line exceeds the cap', async () => {
    // One `data: ` line with no newline: the parser must bail instead of
    // buffering forever — onChunk renews the idle watchdog on every raw
    // chunk, so without the cap a newline-less torrent would also keep the
    // request alive while it eats memory (CodeRabbit review, 2026-12-28).
    const stream = controlled()
    const failure = await (async () => {
      try {
        stream.push(`data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`)
        for await (const _ of readFrames(stream.reader, { firstEventMs: 0, idleMs: 0 })) {
          // no complete frame ever arrives
        }
        return null
      } catch (error) {
        return error
      }
    })()
    expect(failure).toBeInstanceOf(StreamParseOverflowError)
    expect((failure as StreamParseOverflowError).retryable).toBe(true)
    stream.close()
  })

  it('bounds a complete oversized event: line arriving in one chunk', async () => {
    // CodeRabbit round 22: only addLinePart() (the split-line path) checked the
    // line cap, so a COMPLETE `event:`/`id:` line inside one chunk bypassed it
    // entirely — the same oversized line overflowed when split across chunks
    // but passed when whole (network chunking changed the verdict), and
    // event:/id: values had no other bound. Every complete line is now checked
    // before field parsing, with the same cap + prefix slack.
    const stream = controlled()
    const failure = await (async () => {
      try {
        stream.push(`event: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}\n\n`)
        for await (const _ of readFrames(stream.reader, { firstEventMs: 0, idleMs: 0 })) {
          // the frame never completes: the overflow is stashed first
        }
        return null
      } catch (error) {
        return error
      }
    })()
    expect(failure).toBeInstanceOf(StreamParseOverflowError)
    expect((failure as StreamParseOverflowError).retryable).toBe(true)
    stream.close()
  })

  it('still parses a legitimate multi-megabyte frame', async () => {
    // A whole-message FULL_MSG_NOTIFY-style line, well under the cap.
    const stream = controlled()
    const collected: number[] = []
    const run = (async () => {
      for await (const f of readFrames(stream.reader, { firstEventMs: 0, idleMs: 0 })) {
        collected.push(f.data.length)
      }
    })()
    stream.push(`event: FULL_MSG_NOTIFY\ndata: ${'y'.repeat(2 * 1024 * 1024)}\n\n`)
    stream.close()
    await run
    expect(collected).toEqual([2 * 1024 * 1024])
  })

  it('bounds a torrent of empty data lines by the line cap', async () => {
    // Zero-byte values: frameDataBytes would never grow past the byte cap,
    // but onChunk renews the watchdog on every raw chunk — the line cap must
    // stop the array from growing without bound (CodeRabbit round 4).
    const stream = controlled()
    const failure = await (async () => {
      try {
        stream.push('data:\n'.repeat(MAX_STREAM_FRAME_LINES + 16))
        for await (const _ of readFrames(stream.reader, { firstEventMs: 0, idleMs: 0 })) {
          // no terminating blank line: the frame never completes
        }
        return null
      } catch (error) {
        return error
      }
    })()
    expect(failure).toBeInstanceOf(StreamParseOverflowError)
    expect((failure as StreamParseOverflowError).retryable).toBe(true)
    stream.close()
  })

  it('parses a legitimate long line delivered one byte per chunk', async () => {
    // ~70 KiB data line, one byte per chunk: far more fragments than the
    // fragment cap, but the total is legitimate. Coalescing must keep the
    // line alive instead of raising a network error (CodeRabbit round 9).
    const stream = controlled()
    const collected: number[] = []
    const run = (async () => {
      for await (const f of readFrames(stream.reader, { firstEventMs: 0, idleMs: 0 })) {
        collected.push(f.data.length)
      }
    })()
    const payload = 'z'.repeat(70 * 1024)
    const bytes = new TextEncoder().encode(`data: ${payload}\n\n`)
    for (let i = 0; i < bytes.length; i += 1) {
      stream.push(String.fromCharCode(bytes[i]!))
    }
    stream.close()
    await run
    expect(collected).toEqual([payload.length])
  })

  it('parses a value at the cap boundary identically whether chunked or not', async () => {
    // A value of exactly cap-1 must survive BOTH delivery shapes: the wire
    // prefix (`data: `, plus a possible `\r`) counts toward the fragment-path
    // line budget while the completed-line path counts only the value, so
    // the fragment cap carries a small slack; the value-based frameDataBytes
    // cap stays the authoritative bound (CodeRabbit PR #33). Without the
    // slack this value parses as one chunk but throws when split.
    const value = 'x'.repeat(MAX_STREAM_PARSE_BYTES - 1)
    const parse = async (chunks: string[]): Promise<number[]> => {
      const stream = controlled()
      const collected: number[] = []
      const run = (async () => {
        for await (const f of readFrames(stream.reader, { firstEventMs: 0, idleMs: 0 })) {
          collected.push(f.data.length)
        }
      })()
      for (const c of chunks) stream.push(c)
      stream.close()
      await run
      return collected
    }
    expect(await parse([`data: ${value}\n\n`])).toEqual([value.length])
    expect(await parse(['data: ', value, '\n\n'])).toEqual([value.length])
  })

  it('delivers a completed answer frame before propagating a same-chunk overflow', async () => {
    // CodeRabbit PR #33: the answer frame and the overflowing torrent arrive
    // in the SAME push. The completed frame must reach the consumer first;
    // the overflow only then. Previously the whole batch was discarded, so a
    // chunked complete answer looked like a retryable failure.
    const stream = controlled()
    const collected: string[] = []
    const failure = await (async () => {
      try {
        stream.push(frame('STREAM_CHUNK', 'ANSWER') + `data: ${'x'.repeat(MAX_STREAM_PARSE_BYTES + 4096)}`)
        for await (const f of readFrames(stream.reader, { firstEventMs: 0, idleMs: 0 })) {
          collected.push(f.data)
        }
        return null
      } catch (error) {
        return error
      }
    })()
    stream.close()
    expect(collected).toEqual(['ANSWER'])
    expect(failure).toBeInstanceOf(StreamParseOverflowError)
  })
})

describe('settleStream', () => {
  it('calls a stream with no end marker truncated, even when text arrived', () => {
    expect(settleStream({ terminated: false, sawContent: true, sawToolCall: false }))
      .toEqual({ truncated: true, empty: false })
  })

  it('calls an ended stream complete', () => {
    expect(settleStream({ terminated: true, sawContent: true, sawToolCall: false }))
      .toEqual({ truncated: false, empty: false })
  })

  it('flags a stream that delivered nothing at all', () => {
    expect(settleStream({ terminated: true, sawContent: false, sawToolCall: false }))
      .toEqual({ truncated: false, empty: true })
  })
})
