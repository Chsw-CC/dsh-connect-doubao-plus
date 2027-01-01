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

/** Incrementally parse lines and retain only the unfinished line and frame. */
class FrameParser {
  private frame: PendingFrame | undefined
  private lineParts: string[] = []
  private linePartsBytes = 0
  private frameDataLines = 0
  private frameDataBytes = 0
  /**
   * Set when a line or frame overflows its cap. {@link FrameParser.push}
   * records it instead of throwing so the frames completed BEFORE the
   * overflowing line still reach the consumer; {@link readFrames} raises it
   * after those frames have been delivered (CodeRabbit PR #33).
   */
  overflowError: StreamParseOverflowError | undefined

  private addLinePart(line: string): void {
    this.linePartsBytes += Buffer.byteLength(line)
    this.lineParts.push(line)
    // Coalesce once the fragment count grows: fine-grained network chunking
    // (e.g. one byte per chunk) must not reject a legitimate line whose
    // TOTAL bytes are still under the cap — joining keeps the array bounded
    // instead of throwing (CodeRabbit full-review round 9). The byte cap
    // still bounds single-line size; the logical `data:`-line cap lives on
    // the frame side (frameDataLines) and is unaffected by chunking.
    if (this.lineParts.length > MAX_STREAM_FRAME_LINES) {
      this.lineParts = [this.lineParts.join('')]
    }
    // Slack so network chunking cannot change the verdict for the same
    // content: the wire prefix (`data: ` / `event: ` / `id: `, plus `\r`)
    // counts into linePartsBytes, while the completed-line path counts only
    // the value (+1 joiner). Without slack, a value of exactly cap-1
    // succeeds as one chunk but throws when split (CodeRabbit PR #33). The
    // value-based frameDataBytes cap stays the authoritative size bound.
    if (this.linePartsBytes > MAX_STREAM_PARSE_BYTES + 16) {
      throw new StreamParseOverflowError('line', this.linePartsBytes, this.lineParts.length)
    }
  }

  push(chunk: string): { frames: StreamFrame[]; consumed: number } {
    const frames: StreamFrame[] = []
    let start = 0
    let consumed = 0

    // CodeRabbit PR #33: frames completed BEFORE an overflowing line must
    // still reach the consumer. An answer frame followed by a newline-less
    // torrent in the SAME chunk used to lose the frames too (the throw
    // discarded the whole batch), so a complete answer could look like a
    // retryable failure. The overflow is remembered instead and raised by
    // readFrames after the completed frames have been delivered; a consumer
    // that stops at its end marker (doubao-upstream breaks on SSE_REPLY_END)
    // never sees it.
    for (let newline = chunk.indexOf('\n'); newline !== -1; newline = chunk.indexOf('\n', start)) {
      let line = chunk.slice(start, newline)
      start = newline + 1
      try {
        if (this.lineParts.length > 0) {
          this.addLinePart(line)
          line = this.lineParts.join('')
          this.lineParts = []
          this.linePartsBytes = 0
        }
        // CodeRabbit round 22: a complete line arriving WITHIN one chunk used
        // to skip the length bound entirely — only addLinePart() (the split
        // path) checked it, so the same oversized `event:`/`id:` line passed
        // when whole and overflowed when split (network chunking changed the
        // verdict). Bound every complete line before field parsing with the
        // same cap + prefix slack addLinePart() uses; the catch below stashes
        // the overflow so completed frames are still delivered first (round 12).
        // CodeRabbit round 30: measure BEFORE stripping the trailing `\r` —
        // addLinePart() counts the `\r` a split line still carries, so the
        // strip-first order let the same CRLF-terminated line pass whole and
        // overflow split (one byte apart). Both paths now meter the line
        // including its `\r`.
        if (Buffer.byteLength(line) > MAX_STREAM_PARSE_BYTES + 16) {
          throw new StreamParseOverflowError('line', Buffer.byteLength(line), 1)
        }
        if (line.endsWith('\r')) line = line.slice(0, -1)

        if (line === '') {
          consumed = start
          const frame = this.frame
          this.frame = undefined
          this.frameDataBytes = 0
          this.frameDataLines = 0
          if (frame !== undefined && (frame.data.length > 0 || frame.event !== undefined)) {
            frames.push({
              ...(frame.id !== undefined ? { id: frame.id } : {}),
              ...(frame.event !== undefined ? { event: frame.event } : {}),
              data: frame.data.join('\n'),
            })
          }
          continue
        }
        if (line.startsWith(':')) continue

        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        if (field !== 'id' && field !== 'event' && field !== 'data') continue
        const valueStart = colon + (line[colon + 1] === ' ' ? 2 : 1)
        const value = colon < 0 ? '' : line.slice(valueStart)
        this.frame ??= { data: [] }
        if (field === 'event') this.frame.event = value
        else if (field === 'id') this.frame.id = value
        else {
          // +1 per line accounts for the '\n' joiner, so even empty `data:`
          // lines grow the accounted budget (CodeRabbit full-review round 4).
          this.frameDataBytes += Buffer.byteLength(value) + 1
          this.frameDataLines += 1
          if (this.frameDataBytes > MAX_STREAM_PARSE_BYTES || this.frameDataLines > MAX_STREAM_FRAME_LINES) {
            throw new StreamParseOverflowError('frame', this.frameDataBytes, this.frameDataLines)
          }
          this.frame.data.push(value)
        }
      } catch (error) {
        if (error instanceof StreamParseOverflowError) {
          this.overflowError ??= error
          return { frames, consumed }
        }
        throw error
      }
    }

    if (start < chunk.length) {
      try {
        this.addLinePart(chunk.slice(start))
      } catch (error) {
        if (error instanceof StreamParseOverflowError) {
          this.overflowError ??= error
        } else {
          throw error
        }
      }
    }
    return { frames, consumed }
  }
}

/** Parse complete frames from one buffer and return their untouched tail. */
export function parseFrames(buffer: string): { frames: StreamFrame[]; rest: string } {
  const parser = new FrameParser()
  const { frames, consumed } = parser.push(buffer)
  // One-shot callers have no frame-delivery loop to hand completed frames
  // to, so an overflow still throws here (the historical contract; only
  // tests/benches use parseFrames).
  if (parser.overflowError !== undefined) throw parser.overflowError
  return { frames, rest: buffer.slice(consumed) }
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

/**
 * Cap for the parser's pending buffers: one incomplete line, or one
 * incomplete frame's accumulated data lines. A peer that keeps sending bytes
 * without a newline must not grow the buffer without bound — `onChunk`
 * renews the idle watchdog on every raw chunk, so without this cap a
 * newline-less torrent would also keep the request alive while it eats
 * memory (CodeRabbit review, 2026-12-28). Legitimate frames — including
 * whole-message `FULL_MSG_NOTIFY` lines on long turns — stay far below this.
 */
export const MAX_STREAM_PARSE_BYTES = 16 * 1024 * 1024

/**
 * Cap on the NUMBER of pending fragments per incomplete line / data lines per
 * incomplete frame. The byte cap alone cannot bound a torrent of EMPTY `data:`
 * lines (every value is zero bytes, so `frameDataBytes` never grows while the
 * array does), and `onChunk` renews the watchdog on every raw chunk (CodeRabbit
 * full-review round 4). Legitimate frames carry a handful of data lines.
 */
export const MAX_STREAM_FRAME_LINES = 65_536

/**
 * Raised when a pending line or frame grows past {@link MAX_STREAM_PARSE_BYTES}.
 * readFrames' existing `finally` cancels the reader on the way out.
 */
export class StreamParseOverflowError extends Error {
  readonly retryable: boolean
  constructor(what: 'line' | 'frame', bytes: number, lines: number) {
    super(
      `豆包 SSE 解析缓冲超限（未完成${what === 'line' ? '行' : '帧'}累计 ${bytes} 字节 / ${lines} 段，上限 ${MAX_STREAM_PARSE_BYTES} 字节 / ${MAX_STREAM_FRAME_LINES} 段），已中止这一轮。`,
    )
    this.name = 'StreamParseOverflowError'
    this.retryable = true
  }
}

export interface ReadStreamOptions {
  /** Budget before the FIRST byte arrives (thinking/prefill is silent). 0 disables. */
  firstEventMs?: number
  /** Budget between frames once the stream has started. 0 disables. */
  idleMs?: number
  /**
   * Called for every raw chunk received, BEFORE parsing. SSE comment lines
   * (`: keepalive`) are dropped by the frame parser, so this is the only
   * signal that a silent-but-alive socket is still sending something;
   * transports wire it to the request lifecycle's activity notification so a
   * heartbeat-only turn is not aborted by the lifecycle budget.
   */
  onChunk?: () => void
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
  const onChunk = options.onChunk
  const decoder = new TextDecoder()
  const parser = new FrameParser()
  let sawBytes = false

  type Chunk = Awaited<ReturnType<typeof reader.read>>
  const readChunk = async (): Promise<Chunk> => {
    const budget = sawBytes ? idleMs : firstEventMs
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
        // Close a final frame even if the upstream omitted the blank line.
        const flushed = parser.push(`${decoder.decode()}\n\n`)
        yield* flushed.frames
        if (parser.overflowError !== undefined) throw parser.overflowError
        return
      }
      // ANY raw byte means the stream has started: switch to the idle budget
      // even when this chunk is only an SSE comment. The parser drops
      // comments, so a comment-only opening must not keep the shorter
      // first-event budget — a heartbeat proves the socket is alive
      // (CodeRabbit review, 2026-12-28).
      sawBytes = true
      if (onChunk !== undefined) onChunk()
      const { frames } = parser.push(decoder.decode(value, { stream: true }))
      for (const frame of frames) yield frame
      // Deliver the completed frames above FIRST, then propagate a parse
      // overflow that a LATER line in the same chunk raised (CodeRabbit PR
      // #33). A consumer that broke out on its end marker never reaches
      // here — the generator is closed and the overflow is discarded with
      // an answer that already completed.
      if (parser.overflowError !== undefined) throw parser.overflowError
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
