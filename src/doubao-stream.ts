/**
 * Doubao stream transport.
 *
 * WHY THIS IS A SEPARATE MODULE
 *
 * The turn logic above it (frame `handle`, block collection, terminal verdict)
 * used to live in one 3,370-line file together with the transport. That made the
 * two impossible to test apart: a watchdog test had to stand up the whole
 * upstream, and a protocol change could not be reasoned about without reading
 * socket handling. This module owns exactly one job — turn a `Response` body
 * into framed events under a silence budget — and knows nothing about Doubao's
 * event vocabulary. Modeled on the reference transport in `dsh-our-free-model`
 * (`src/accounts/core/wire.js`), which draws the same line.
 *
 * BYTEDANCE'S FRAME SHAPE IS NOT SSE
 *
 * Frames are three lines — `id:`, `event:`, `data:` — then a blank line. A
 * `data:`-only parser (what every generic SSE library does) silently drops every
 * event, which is why this parses line structure instead of searching for a
 * substring.
 *
 * @module dsh-connect-doubao-plus/stream
 */

/** One decoded frame. `data` is always present, empty when the frame carries none. */
export interface StreamFrame {
  id?: string
  event?: string
  data: string
}

/** A frame still being assembled, before its terminating blank line arrived. */
interface PendingFrame {
  id?: string
  event?: string
  data: string[]
}

/**
 * Parse frames out of a decoded text buffer.
 *
 * Returns the COMPLETE frames and the unconsumed tail. The caller appends more
 * decoded text to `rest` and calls again; nothing is re-scanned from the start,
 * so a slow stream stays linear rather than quadratic.
 *
 * Only the lines of one frame are ever held as substrings. An earlier revision
 * re-scanned the whole buffer for both terminators whenever one style was
 * absent, which is quadratic on a long turn.
 */
export function parseFrames(buffer: string): { frames: StreamFrame[]; rest: string } {
  const frames: StreamFrame[] = []
  let frame: PendingFrame | undefined
  let lineStart = 0
  /** End offset of the last COMPLETE frame; the tail starts there. */
  let consumed = 0

  while (true) {
    const newline = buffer.indexOf('\n', lineStart)
    if (newline < 0) break
    let line = buffer.slice(lineStart, newline)
    lineStart = newline + 1
    // A CRLF body leaves the carriage return on every line but the last.
    if (line.endsWith('\r')) line = line.slice(0, -1)

    if (line === '') {
      // A blank line closes the frame. Frames with neither data nor event are
      // keep-alive padding and are dropped rather than yielded as empty events.
      if (frame !== undefined && (frame.data.length > 0 || frame.event !== undefined)) {
        frames.push({
          ...(frame.id !== undefined ? { id: frame.id } : {}),
          ...(frame.event !== undefined ? { event: frame.event } : {}),
          data: frame.data.length === 1 ? (frame.data[0] as string) : frame.data.join('\n'),
        })
      }
      frame = undefined
      consumed = lineStart
      continue
    }
    // A comment line (": keep-alive") is not part of any frame.
    if (line.startsWith(':')) continue

    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'id' || field === 'event' || field === 'data') {
      frame ??= { data: [] }
      if (field === 'event') frame.event = value
      else if (field === 'id') frame.id = value
      else frame.data.push(value)
    }
  }

  return { frames, rest: consumed === 0 ? buffer : buffer.slice(consumed) }
}

/**
 * Raised when the upstream goes silent for longer than its budget.
 *
 * Carries the same Chinese wording the shim has always shown, because the shim
 * classifies a provider failure by matching that phrasing.
 */
export class StreamSilenceError extends Error {
  readonly retryable: boolean

  constructor(budgetMs: number) {
    super(`豆包 ${String(Math.round(budgetMs / 1000))} 秒没有回传任何数据，已中止这一轮（网络中断或上游卡住）。`)
    this.name = 'StreamSilenceError'
    this.retryable = true
  }
}

export interface ReadStreamOptions {
  /** Budget before the FIRST byte arrives (thinking/prefill is silent). 0 disables. */
  firstEventMs?: number
  /** Budget between frames once the stream has started. 0 disables. */
  idleMs?: number
}

/**
 * Yield decoded frames from a response body, enforcing two silence budgets.
 *
 * The two budgets are deliberately separate. Measured 2026-11-29 on a healthy
 * session: one short turn in six sat 83 s before its first byte, and a long
 * DeepSeek turn took 28 s to first token. A single overall deadline would kill
 * both; one shared idle window would let a stalled socket sit far longer than a
 * turn that is merely thinking. `fetch` has no receive timeout of its own, so
 * without this a stalled socket never errors and the turn never ends.
 */
export async function* readFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: ReadStreamOptions = {},
): AsyncGenerator<StreamFrame> {
  const firstEventMs = options.firstEventMs ?? 120_000
  const idleMs = options.idleMs ?? 240_000
  const decoder = new TextDecoder()
  let buffer = ''
  let sawFrame = false

  type Chunk = Awaited<ReturnType<typeof reader.read>>
  const readChunk = async (): Promise<Chunk> => {
    const budget = sawFrame ? idleMs : firstEventMs
    if (budget <= 0) return await reader.read()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StreamSilenceError(budget)), budget)
    })
    try {
      return await Promise.race([reader.read(), deadline])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  try {
    while (true) {
      const { done, value } = await readChunk()
      if (done) {
        // A socket can close mid-frame. The residual is still a real frame for
        // any provider that omits the trailing blank line, so close it
        // explicitly: appending the terminator makes parseFrames flush the
        // pending frame instead of silently discarding the last event of the
        // stream (which, on a short turn, is the end marker itself).
        const tail = buffer + decoder.decode()
        if (tail !== '') {
          const { frames } = parseFrames(`${tail}\n\n`)
          for (const frame of frames) yield frame
        }
        return
      }
      buffer += decoder.decode(value, { stream: true })
      const { frames, rest } = parseFrames(buffer)
      buffer = rest
      if (frames.length > 0) sawFrame = true
      for (const frame of frames) yield frame
    }
  } finally {
    // Cancel before releasing: releasing the lock with the body still unread
    // leaves the connection — and the upstream turn — running to completion.
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Inputs to {@link settleStream}. */
export interface StreamSettlement {
  /** True once the server sent its own end marker. */
  terminated: boolean
  /** True when any answer or reasoning text was delivered. */
  sawContent: boolean
  /** True when a tool call was delivered. */
  sawToolCall: boolean
}

/**
 * Decide the verdict for a stream that has ended.
 *
 * A stream that ended without the server's own end marker was cut off. Reporting
 * that as a normal stop hands the caller a truncated answer that looks complete
 * — the worst outcome, because nothing downstream can detect it. This is the
 * reference implementation's rule (`settleStream` in `wire.js`).
 */
export function settleStream(state: StreamSettlement): { truncated: boolean; empty: boolean } {
  const empty = !state.sawContent && !state.sawToolCall
  return { truncated: !state.terminated, empty }
}
