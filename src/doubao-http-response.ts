import type { ServerResponse } from 'node:http'

/**
 * Default idle budget for the shim's request lifecycle (ms).
 *
 * WHY 30 MINUTES. This timer aborts a turn when upstream goes silent, and the
 * same number feeds the pi-ai adapter's `streamIdleTimeoutMs`. The old
 * 5-minute default was SHORTER than every other watchdog in the stack (ACP
 * turn idle 30 min, direct path per-read idle 240 s renewed by Doubao's
 * heartbeats), so a long agent run — a tool execution that emits nothing for
 * minutes — was always cut off by THIS timer first. Reference:
 * magpie-doubao-work-auth's `stream.mjs` keeps only a per-read idle timeout
 * that every chunk renews; a silent-but-alive turn must survive. 30 min
 * matches the ACP turn budget; `DSH_DOUBAO_REQUEST_IDLE_MS=0` disables it.
 */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 1_800_000

/**
 * Node clamps `setTimeout` delays above 2^31-1 ms to 1 ms, so a budget larger
 * than this would abort immediately instead of waiting longer. Every env
 * budget parser caps at this value (CodeRabbit review, 2026-12-28).
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Resolve the idle budget at call time so the env knob works per profile. */
export function doubaoStreamIdleMs(): number {
  const raw = process.env.DSH_DOUBAO_REQUEST_IDLE_MS?.trim()
  if (raw === undefined || raw === '') return DOUBAO_STREAM_IDLE_TIMEOUT_MS
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 && n <= MAX_TIMER_DELAY_MS
    ? n
    : DOUBAO_STREAM_IDLE_TIMEOUT_MS
}

/**
 * The budget to hand the HOST's stream watchdog.
 *
 * `@deepseek-ai/dsh-llm-pi-ai` validates `streamIdleTimeoutMs` as a POSITIVE
 * finite value, and its watchdog (`@deepseek-ai/dsh-timeout` `idleWatchdog`)
 * only renews when the provider stream YIELDS a chunk — `pulse()` is never
 * called (verified against the shipped app.asar, 2026-12-28). SSE comment
 * heartbeats never become stream yields, so a heartbeat-only task would be
 * aborted by the host at the env budget even though the plugin's own
 * activity-aware watchdogs (renewed by `onChunk`/`onEvent`, including
 * comments) would keep it alive. The host copy is therefore a LAST-RESORT
 * backstop for a wedged stream — a dead socket is still caught by the
 * plugin's own lifecycle timer — and stays at 24 h regardless of the env
 * knob, which tunes the heartbeat-aware plugin budgets (CodeRabbit
 * full-review round 4).
 */
export const HOST_STREAM_IDLE_DISABLED_MS = 86_400_000

export function hostStreamIdleTimeoutMs(): number {
  return HOST_STREAM_IDLE_DISABLED_MS
}

export class DoubaoRequestTimeoutError extends Error {
  constructor(idleMs: number) {
    super(`豆包 ${Math.round(idleMs / 1000)} 秒内没有返回任何数据，已中止本次请求。`)
    this.name = 'DoubaoRequestTimeoutError'
  }
}

export interface DoubaoRequestLifecycle {
  signal: AbortSignal
  onActivity(): void
  clientGone(): boolean
  release(): void
  abortUpstream(reason?: Error): void
}

/** Stop upstream work when the client leaves or generation goes idle. */
export function createRequestLifecycle(
  res: ServerResponse,
  options: { idleMs?: number } = {},
): DoubaoRequestLifecycle {
  const idleMs = options.idleMs ?? doubaoStreamIdleMs()
  const abort = new AbortController()
  let gone = false
  let released = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const disarm = (): void => {
    clearTimeout(timer)
    timer = undefined
  }
  const abortUpstream = (reason = new Error('豆包上游请求已中止。')): void => {
    disarm()
    abort.abort(reason)
  }
  const onActivity = (): void => {
    if (released || abort.signal.aborted) return
    disarm()
    // A budget of 0 disables the idle abort entirely. Arming a 0 ms timer
    // here would abort every request immediately instead — the opposite of
    // what `DSH_DOUBAO_REQUEST_IDLE_MS=0` promises.
    if (idleMs <= 0) return
    timer = setTimeout(() => abortUpstream(new DoubaoRequestTimeoutError(idleMs)), idleMs)
    timer.unref?.()
  }
  const release = (): void => {
    released = true
    disarm()
    res.off('close', onClose)
    res.off('finish', release)
  }
  const onClose = (): void => {
    if (!res.writableEnded) {
      gone = true
      abort.abort()
    }
    release()
  }

  if (res.destroyed || res.writableEnded) onClose()
  else {
    res.once('close', onClose)
    res.once('finish', release)
    onActivity()
  }
  return { signal: abort.signal, onActivity, clientGone: () => gone, release, abortUpstream }
}

/** Batch SSE writes and bound queued data while waiting for socket drain. */
export interface DoubaoStreamSink {
  /** Queue-or-write one chunk, honouring backpressure, coalescing per tick. */
  write(text: string): void
  /** Emit one SSE comment line; skipped while the socket is backed up. */
  beat(): void
  /**
   * Hand anything still queued to the socket RIGHT NOW.
   *
   * Required before `res.end()`: writes are coalesced into a microtask, and
   * ending the response first would drop the last batch on the floor.
   */
  flush(): void
  dispose(): void
}

/** A client this far behind is not coming back; fail the turn instead of buffering. */
const SSE_MAX_QUEUED_BYTES = 4 * 1024 * 1024

/** Silence after which the client gets a comment line to chew on. */
const SSE_HEARTBEAT_MS = 15_000

export function createStreamSink(
  res: ServerResponse,
  options: { heartbeatMs?: number; maxQueuedBytes?: number; onOverflow?: (error: Error) => void } = {},
): DoubaoStreamSink {
  const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS
  const maxQueuedBytes = options.maxQueuedBytes ?? SSE_MAX_QUEUED_BYTES

  let blocked = false
  let queued: string[] = []
  let queuedBytes = 0
  let flushScheduled = false
  let disposed = false
  let lastWriteAt = Date.now()

  const usable = (): boolean => !disposed && !res.writableEnded && !res.destroyed

  const clearQueue = (): void => {
    queued = []
    queuedBytes = 0
  }

  /**
   * Hand the whole pending batch to the socket as ONE write.
   *
   * WHY. A read from Doubao routinely carries dozens of frames, and each of
   * them used to be its own `res.write()`. Measured on a loopback socket: 5 000
   * SSE chunks cost 36–54 ms written one by one and 2.6–3.3 ms written as a
   * batch — every write pays a syscall plus a chunked-encoding frame, and the
   * client receives the same bytes either way (SSE delimits with `data:` blocks,
   * not with transport chunks).
   *
   * `res.write` returning false does NOT mean the bytes were lost: they are in
   * Node's socket buffer, and the only consequence is that we must stop writing
   * until `drain`.
   */
  const pumpNow = (force = false): void => {
    if (queuedBytes === 0) return
    if (!usable()) {
      clearQueue()
      return
    }
    // `force` exists for `flush()`: at the end of a turn the response is about
    // to close, so handing the batch to Node (even though the socket is full)
    // is the only way those bytes ever reach the client. `blocked` is advisory.
    if (blocked && !force) return
    const batch = queued
    queued = []
    queuedBytes = 0
    lastWriteAt = Date.now()
    if (!res.write(batch.join(''))) blocked = true
  }

  /** Coalesce every write made in this tick into one socket write. */
  const scheduleFlush = (): void => {
    if (flushScheduled) return
    flushScheduled = true
    queueMicrotask(() => {
      flushScheduled = false
      pumpNow()
    })
  }

  const flush = (): void => {
    flushScheduled = false
    pumpNow(true)
  }

  const write = (text: string): void => {
    if (!usable() || text === '') return
    lastWriteAt = Date.now()
    // Fast path: nothing pending, so the first chunk of a burst goes out at
    // once and interactive latency does not wait for the tick to end.
    //
    // The tick is then marked open: everything else that arrives before the
    // microtask runs is collected and sent as ONE write. Without this marker a
    // burst would take the fast path once per chunk (the queue never has
    // anything in it), which is exactly the per-event write this exists to
    // avoid.
    if (!blocked && queuedBytes === 0 && !flushScheduled) {
      if (!res.write(text)) blocked = true
      scheduleFlush()
      return
    }
    const bytes = Buffer.byteLength(text)
    if (queuedBytes + bytes > maxQueuedBytes) {
      clearQueue()
      options.onOverflow?.(new Error(
        `客户端读取过慢，已中止本轮：未发送的缓冲超过 ${Math.round(maxQueuedBytes / 1048576)} MB。`,
      ))
      return
    }
    queued.push(text)
    queuedBytes += bytes
    if (!blocked) scheduleFlush()
  }

  const onDrain = (): void => {
    blocked = false
    pumpNow()
  }
  res.on('drain', onDrain)

  const timer = heartbeatMs > 0 ? setInterval(() => {
    if (!usable() || blocked) return
    if (Date.now() - lastWriteAt < heartbeatMs) return
    // Skip the queue on purpose: a backed-up socket already has bytes to
    // deliver, and a heartbeat is the first thing that may be dropped.
    lastWriteAt = Date.now()
    if (res.write(': keepalive\n\n')) return
    blocked = true
  }, Math.max(500, Math.floor(heartbeatMs / 2))) : undefined
  timer?.unref?.()

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clearInterval(timer)
    res.off('drain', onDrain)
    res.off('finish', dispose)
    res.off('close', dispose)
    clearQueue()
  }
  res.once('finish', dispose)
  res.once('close', dispose)

  return {
    write,
    beat: () => { if (!blocked) write(': keepalive\n\n') },
    flush,
    dispose,
  }
}
