/**
 * The inbound body cap must ANSWER, not hang up.
 *
 * Measured 2026-12-08 against the real shim: a body over the cap came back as a
 * bare `fetch failed` instead of 413, because `readBody` called `req.destroy()`
 * before the handler could write the rejection. The client therefore could not
 * tell "too large" from "server died", and a declared multimillion-byte upload
 * looked like a network fault.
 *
 * The cap itself is derived from the image contract (see
 * `MAX_INBOUND_BODY_BYTES`), so it is far above the old unrelated 4 MiB — the
 * second test pins that, because a regression there rejects ordinary photos
 * before the decoder ever sees them.
 *
 * Credentials are INJECTED on purpose. The handler checks the account BEFORE it
 * reads the body, so a shim built from the machine's real login answers 401 on a
 * CI runner that never signed in — the cap was then never exercised there, which
 * is exactly how this test first failed on ubuntu and macOS while passing on a
 * signed-in Windows box.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/doubao-auth.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/doubao-shim.ts'
import { MAX_IMAGES_PER_TURN, MAX_IMAGE_BYTES, MAX_INBOUND_BODY_BYTES } from '../src/doubao-image-input.ts'

const realFetch = globalThis.fetch
let shim: DoubaoShim | undefined

/** Enough to pass the sign-in gate; the body cap is decided before any request. */
const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test',
  pairs: new Map(REQUIRED_COOKIE_NAMES.map(name => [name, 'test-value'])),
}

afterEach(async () => {
  if (shim !== undefined) await shim.close()
  shim = undefined
})

async function post(body: string | Buffer): Promise<{ status: number; body: string }> {
  const instance = createDoubaoShim({ resolveCredentials: () => credentials })
  shim = instance
  const base = await instance.baseUrl()
  const response = await realFetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + instance.token(),
      'content-type': 'application/json',
    },
    body,
  })
  return { status: response.status, body: await response.text() }
}

describe('inbound body cap', () => {
  it('answers 413 instead of dropping the connection', async () => {
    const result = await post(Buffer.alloc(MAX_INBOUND_BODY_BYTES + 1024 * 1024, 0x78))
    expect(result.status).toBe(413)
    expect(result.body).toContain('payload_too_large')
  })

  it('accepts a body past the old 4 MiB ceiling', async () => {
    // The old cap was 4 MiB, which is smaller than a single declared image once
    // base64 is applied. Anything under the derived cap must reach the JSON
    // decoder, so the answer is 400 (not JSON) — never 413.
    const result = await post(Buffer.alloc(6 * 1024 * 1024, 0x78))
    expect(result.status).toBe(400)
    expect(result.body).toContain('not valid JSON')
  })

  it.each(['null', '[]', '{"messages":[null]}', '{"tools":[null]}'])(
    'rejects a malformed chat envelope %s as a request error', async body => {
      const result = await post(body)
      expect(result.status).toBe(400)
      expect(result.body).toContain('invalid_request')
    },
  )

  it('derives the cap from the image contract', () => {
    expect(MAX_INBOUND_BODY_BYTES).toBe(
      4 * 1024 * 1024 + MAX_IMAGES_PER_TURN * 4 * Math.ceil(MAX_IMAGE_BYTES / 3) + 64 * 1024,
    )
    expect(MAX_INBOUND_BODY_BYTES).toBeGreaterThan(6 * 1024 * 1024)
  })
})
