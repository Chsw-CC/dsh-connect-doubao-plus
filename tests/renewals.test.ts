/**
 * Rotated cookies are half a credential, and both halves must be dropped
 * together.
 *
 * Doubao hands back `x-ms-token` / `set-cookie` values on ordinary responses, so
 * the shim remembers them and overlays them onto the next request's `Cookie:`
 * header. That memory OUTLIVES a login: nothing used to clear it, which meant
 * the first request after a fresh QR scan carried the previous session's rotated
 * cookies on top of the new ones — a session the server reads as still dead, and
 * the user sees "signed in" in the card while every turn is rejected.
 *
 * `invalidateRenewals` already documented the rule; these cases pin the
 * behaviour it promises so the two call sites (revoke-on-session-dead and
 * successful re-login) can rely on it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  applyRenewals,
  buildHeaders,
  invalidateRenewals,
  stopGeneration,
  type DoubaoCredentials,
} from '../src/doubao-upstream.ts'
import { REQUIRED_COOKIE_NAMES } from '../src/doubao-auth.ts'

function session(cookieHeader: string): DoubaoCredentials {
  const pairs = new Map<string, string>()
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name !== undefined && rest.length > 0) pairs.set(name, rest.join('='))
  }
  return { ok: true, header: cookieHeader, pairs }
}

const OLD_SESSION = REQUIRED_COOKIE_NAMES.map((name) => `${name}=old`).join('; ')
const NEW_SESSION = REQUIRED_COOKIE_NAMES.map((name) => `${name}=new`).join('; ')

afterEach(() => {
  invalidateRenewals()
  vi.unstubAllGlobals()
})

describe('rotated cookies', () => {
  it('overlays a rotated value onto the header, then forgets it on invalidateRenewals', async () => {
    // Any response can rotate cookies; `stopGeneration` is the shortest reachable
    // path to `absorbSetCookies` that does not need a live stream.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ status_code: 0 }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-ms-token': 'rotated-ms-token',
          'set-cookie': 'ttwid=rotated-ttwid; Path=/; Domain=.doubao.com',
        },
      },
    )))

    await stopGeneration(session(OLD_SESSION), { conversationId: 'c', questionId: 'q' })
    const withRotation = buildHeaders(session(OLD_SESSION)).cookie
    expect(withRotation).toContain('ttwid=rotated-ttwid')
    expect(withRotation).toContain('msToken=rotated-ms-token')

    invalidateRenewals()

    // Exactly the caller's header again: no rotated value survives.
    expect(buildHeaders(session(OLD_SESSION)).cookie).toBe(OLD_SESSION)
    expect(applyRenewals(NEW_SESSION)).toBe(NEW_SESSION)
  })

  it('drops a rotation from a response that started before invalidateRenewals', async () => {
    // A turn still in flight during a re-login answers about the OLD session.
    // Its Set-Cookie must not be laid over the fresh one.
    let release!: (response: Response) => void
    const gate = new Promise<Response>((resolve) => { release = resolve })
    vi.stubGlobal('fetch', vi.fn(() => gate))

    const pending = stopGeneration(session(OLD_SESSION), { conversationId: 'c', questionId: 'q' })
    invalidateRenewals()
    release(new Response(JSON.stringify({ status_code: 0 }), {
      status: 200,
      headers: { 'x-ms-token': 'stale-ms-token', 'set-cookie': 'ttwid=stale-ttwid; Path=/' },
    }))
    await pending

    expect(buildHeaders(session(OLD_SESSION)).cookie).toBe(OLD_SESSION)
    expect(buildHeaders(session(NEW_SESSION)).cookie).toBe(NEW_SESSION)
  })

  it('never replays one session\'s rotation onto another session', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ status_code: 0 }),
      { status: 200, headers: { 'set-cookie': 'sessionid=dead-session; Path=/' } },
    )))
    await stopGeneration(session(OLD_SESSION), { conversationId: 'c', questionId: 'q' })

    // The rotation belongs to OLD_SESSION's jar. Before the per-session buckets
    // it was stored in one flat map and replayed onto the NEXT jar to be used —
    // which, with an account pool, is a different signed-in account. The server
    // reads a jar mixing two sessions as a tampered or expired login.
    expect(buildHeaders(session(NEW_SESSION)).cookie).toBe(NEW_SESSION)

    // ...and the session that earned it still gets it, or rotation is useless.
    expect(buildHeaders(session(OLD_SESSION)).cookie).toContain('sessionid=dead-session')
  })
})
