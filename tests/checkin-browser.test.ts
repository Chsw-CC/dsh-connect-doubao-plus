/**
 * The browser-driven check-in path.
 *
 * This is the one surface where a mistake costs real points, so the tests pin
 * the behaviours that keep a run safe rather than the happy path alone: exactly
 * one claim is forwarded, the click is a native mouse event (never script
 * `.click()`), a different signed-in account aborts before clicking, and an
 * ambiguous button stops the run.
 */
import { describe, expect, it } from 'vitest'

import {
  CHECKIN_CAMPAIGN_GROUP,
  CHECKIN_ORIGIN,
  CheckinBrowserError,
  claimCheckinWithBrowser,
  readCheckinWithBrowser,
  type BrowserCheckinOptions,
  type CheckinBrowserRuntime,
  type CheckinCdp,
} from '../src/doubao-checkin-browser.ts'

const SESSION = {
  cookie: 'sessionid=fixture-private; ttwid=fixture-ttwid; msToken=fixture-ms; passport_csrf_token=fixture-csrf',
  userAgent: 'Mozilla/5.0 FixtureChrome/152.0.0.0',
}

function task(checked: boolean): Record<string, unknown> {
  return {
    code: 0,
    data: {
      campaign_group_code: CHECKIN_CAMPAIGN_GROUP,
      tasks: [{
        task_kind: 'daily_signin',
        campaign_group_code: CHECKIN_CAMPAIGN_GROUP,
        daily_checkin: {
          checked_in_today: checked,
          reward_status: 3,
          reward: { reward_amount: 200 },
        },
      }],
    },
  }
}

const UA_METADATA = {
  brands: [{ brand: 'Chromium', version: '152' }, { brand: 'Google Chrome', version: '152' }],
  platform: 'macOS',
  platformVersion: '15.0.0',
  architecture: 'arm',
  model: '',
  mobile: false,
  bitness: '64',
  fullVersionList: [{ brand: 'Chromium', version: '152.0.0.0' }, { brand: 'Google Chrome', version: '152.0.0.0' }],
  wow64: false,
}

interface FixtureOptions {
  ids?: string[]
  buttons?: number
  before?: unknown
  after?: unknown
}

function fixture(options: FixtureOptions = {}) {
  const commands: Array<{ method: string; params: Record<string, unknown> }> = []
  const expressions: string[] = []
  const bodies = new Map<string, string>()
  let identities = 0
  let clicks = 0
  let allowed = 0
  let blocked = 0
  let closed = 0
  let count = 0
  const result = (value: unknown) => ({ result: { value } })

  const emit = (method: string, params: Record<string, unknown>): void => {
    cdp.onEvent?.({ method, params, sessionId: 'owned-page' })
  }
  const response = (id: string, payload: unknown): void => {
    bodies.set(id, JSON.stringify(payload))
    emit('Network.responseReceived', { requestId: id, response: { status: 200 } })
    emit('Network.loadingFinished', { requestId: id })
  }
  const activity = (payload: unknown): void => {
    const id = `activity-${++count}`
    emit('Network.requestWillBeSent', {
      requestId: id,
      request: {
        method: 'POST',
        url: `${CHECKIN_ORIGIN}/alice/ug/campaign/v3/detail/?dynamic=private`,
        postData: JSON.stringify({ campaign_group_code: CHECKIN_CAMPAIGN_GROUP }),
      },
    })
    response(id, payload)
  }
  const claim = (): void => {
    const id = 'claim-1'
    const request = {
      method: 'POST',
      url: `${CHECKIN_ORIGIN}/alice/ug/campaign/landing/checkin?a_bogus=private`,
      postData: JSON.stringify({ scene: CHECKIN_CAMPAIGN_GROUP }),
    }
    emit('Network.requestWillBeSent', { requestId: id, request })
    emit('Fetch.requestPaused', { requestId: 'fetch-claim', networkId: id, request })
  }

  const cdp: CheckinCdp = {
    async call(method, params = {}) {
      commands.push({ method, params })
      if (method === 'Browser.getVersion') {
        return { product: 'Chrome/152.0.0.0', userAgent: 'Mozilla/5.0 (Macintosh) HeadlessChrome/152.0.0.0 Safari/537.36' }
      }
      if (method === 'Page.navigate') {
        activity(options.before ?? task(false))
        return {}
      }
      if (method === 'Network.getResponseBody') return { body: bodies.get(String(params.requestId)), base64Encoded: false }
      if (method === 'Fetch.failRequest') { blocked += 1; return {} }
      if (method === 'Fetch.continueRequest') {
        allowed += 1
        response('claim-1', { code: 0, data: { checked_in: true, idempotent: false, reward_status: 3, reward_amount: 200 } })
        activity(options.after ?? task(true))
        return {}
      }
      if (method === 'Input.dispatchMouseEvent') {
        if (params.type === 'mouseReleased') {
          clicks += 1
          claim()
        }
        return {}
      }
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression)
        expressions.push(expression)
        if (expression.includes('await fetch(')) {
          const values = options.ids ?? ['fixture-user']
          const userId = values[Math.min(identities, values.length - 1)]
          identities += 1
          return result({ httpStatus: 200, code: 0, accountCode: 0, userId })
        }
        if (expression.includes('navigator.userAgentData')) return result(UA_METADATA)
        if (expression.includes('ready:document.readyState')) {
          return result({ ready: true, activityPage: true, wrongOrigin: false })
        }
        if (expression.includes('querySelectorAll')) {
          // Script clicks are never allowed to submit the claim.
          expect(expression.includes('.click()')).toBe(false)
          if (!expression.includes('getBoundingClientRect')) return result({ count: options.buttons ?? 1 })
          return result({ count: options.buttons ?? 1, x: 640, y: 450 })
        }
        throw new Error('unexpected expression')
      }
      return {}
    },
  }

  const runtime: CheckinBrowserRuntime = {
    cdp,
    sessionId: 'owned-page',
    targetId: 'owned-target',
    isClosed: () => false,
    close: async () => { closed += 1 },
  }
  const run = (extra: Partial<BrowserCheckinOptions> = {}) => claimCheckinWithBrowser({
    session: SESSION,
    expectedUserId: 'fixture-user',
    directory: '/never-open-a-real-profile',
    timeoutMs: 1_500,
    launch: async () => runtime,
    ...extra,
  })
  const read = (extra: Partial<BrowserCheckinOptions> = {}) => readCheckinWithBrowser({
    session: SESSION,
    expectedUserId: 'fixture-user',
    directory: '/never-open-a-real-profile',
    timeoutMs: 1_500,
    launch: async () => runtime,
    ...extra,
  })
  return { run, read, commands, expressions, stats: () => ({ identities, clicks, allowed, blocked, closed }) }
}

function errorCode(code: string) {
  return (error: unknown) => error instanceof CheckinBrowserError && error.code === code
}

describe('claimCheckinWithBrowser', () => {
  it('clicks once with a native mouse event and forwards exactly one claim', async () => {
    const f = fixture()
    const result = await f.run()
    expect(result).toEqual({ status: 'claimed', reward: 200 })
    expect(f.stats().clicks).toBe(1)
    expect(f.stats().allowed).toBe(1)
    expect(f.stats().closed).toBe(1)
    expect(f.commands.some((command) => command.method === 'Input.dispatchMouseEvent' && command.params.type === 'mousePressed')).toBe(true)
    expect(f.commands.some((command) => command.method === 'Input.dispatchMouseEvent' && command.params.type === 'mouseReleased')).toBe(true)
    // Cookie values never enter a script.
    expect(f.expressions.every((expression) => !expression.includes('fixture-private'))).toBe(true)
  })

  it('reports an already-claimed day without clicking', async () => {
    const f = fixture({ before: task(true) })
    const result = await f.run()
    expect(result).toEqual({ status: 'already', reward: 200 })
    expect(f.stats().clicks).toBe(0)
    expect(f.stats().allowed).toBe(0)
  })

  it('refuses to click when the page is signed in as another account', async () => {
    const f = fixture({ ids: ['someone-else'] })
    await expect(f.run()).rejects.toSatisfy(errorCode('ACCOUNT_CHANGED'))
    expect(f.stats().clicks).toBe(0)
    expect(f.stats().allowed).toBe(0)
    expect(f.stats().closed).toBe(1)
  })

  it('stops when more than one check-in button is visible', async () => {
    const f = fixture({ buttons: 2 })
    await expect(f.run()).rejects.toSatisfy(errorCode('CHECKIN_BUTTON_UNCONFIRMED'))
    expect(f.stats().clicks).toBe(0)
    expect(f.stats().allowed).toBe(0)
  })

  it('reads the panel without arming a claim', async () => {
    const f = fixture({ before: task(true) })
    const result = await f.read()
    expect(result).toEqual({ status: 'already', reward: 200 })
    expect(f.stats().clicks).toBe(0)
    expect(f.stats().allowed).toBe(0)
    expect(f.stats().closed).toBe(1)
  })
})
