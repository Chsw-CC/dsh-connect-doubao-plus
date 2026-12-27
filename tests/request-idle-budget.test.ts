/**
 * Unit tests for the request lifecycle's idle budget (doubao-http-response.ts).
 *
 * `DSH_DOUBAO_REQUEST_IDLE_MS=0` must DISABLE the idle abort, not arm a 0 ms
 * timer that fires immediately (CodeRabbit review, 2026-12-28). A positive
 * budget still aborts when upstream goes silent.
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRequestLifecycle, doubaoStreamIdleMs } from '../src/doubao-http-response.ts'

function fakeRes(): EventEmitter & { writableEnded: boolean; destroyed: boolean } {
  const res = new EventEmitter() as EventEmitter & { writableEnded: boolean; destroyed: boolean }
  res.writableEnded = false
  res.destroyed = false
  return res
}

describe('doubaoStreamIdleMs', () => {
  const saved = process.env.DSH_DOUBAO_REQUEST_IDLE_MS
  afterEach(() => {
    if (saved === undefined) delete process.env.DSH_DOUBAO_REQUEST_IDLE_MS
    else process.env.DSH_DOUBAO_REQUEST_IDLE_MS = saved
  })

  it('defaults to 30 minutes', () => {
    delete process.env.DSH_DOUBAO_REQUEST_IDLE_MS
    expect(doubaoStreamIdleMs()).toBe(1_800_000)
  })

  it('honours 0 (disable) and clamps malformed values', () => {
    process.env.DSH_DOUBAO_REQUEST_IDLE_MS = '0'
    expect(doubaoStreamIdleMs()).toBe(0)
    process.env.DSH_DOUBAO_REQUEST_IDLE_MS = 'abc'
    expect(doubaoStreamIdleMs()).toBe(1_800_000)
    process.env.DSH_DOUBAO_REQUEST_IDLE_MS = '-5'
    expect(doubaoStreamIdleMs()).toBe(1_800_000)
  })
})

describe('createRequestLifecycle idle budget', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('idleMs=0 never arms the abort timer', () => {
    vi.useFakeTimers()
    const res = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 0 })
    lifecycle.onActivity()
    // An hour of "silence" must not abort: 0 disables the budget.
    vi.advanceTimersByTime(60 * 60 * 1000)
    expect(lifecycle.signal.aborted).toBe(false)
    lifecycle.release()
  })

  it('a positive budget aborts when upstream goes silent', () => {
    vi.useFakeTimers()
    const res = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 1000 })
    vi.advanceTimersByTime(1001)
    expect(lifecycle.signal.aborted).toBe(true)
    lifecycle.release()
  })

  it('a positive budget renews on activity', () => {
    vi.useFakeTimers()
    const res = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 1000 })
    vi.advanceTimersByTime(800)
    lifecycle.onActivity()
    vi.advanceTimersByTime(800)
    // 800ms after the renewal: still alive; the old deadline is gone.
    expect(lifecycle.signal.aborted).toBe(false)
    vi.advanceTimersByTime(300)
    expect(lifecycle.signal.aborted).toBe(true)
    lifecycle.release()
  })

  it('client disconnect aborts regardless of the budget', () => {
    vi.useFakeTimers()
    const res = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 0 })
    res.writableEnded = false
    res.emit('close')
    expect(lifecycle.clientGone()).toBe(true)
    expect(lifecycle.signal.aborted).toBe(true)
    lifecycle.release()
  })
})
