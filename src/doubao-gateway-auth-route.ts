/**
 * Web route for gateway identity login / logout and account-consistency status.
 * The card renders the matching buttons; this module keeps the route thin and
 * testable.
 *
 * @module dsh-connect-doubao-plus/gateway-auth-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import { guard, json, type WebServerLike } from './doubao-status.ts'
import { gatewayAuthAction, gatewayAuthStatus } from './doubao-gateway-auth.ts'

export const DOUBAO_GATEWAY_AUTH_PATH = '/plugins/dsh-connect-doubao-plus/gateway-auth'

export function registerDoubaoGatewayAuthRoute(ctx: { webServer: WebServerLike }): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_GATEWAY_AUTH_PATH,
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      if (req.method === 'GET') {
        json(res, 200, await gatewayAuthStatus())
        return
      }
      let body: unknown = {}
      try {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const text = Buffer.concat(chunks).toString('utf8')
        body = text === '' ? {} : JSON.parse(text)
      } catch {
        json(res, 400, { error: 'invalid JSON body' })
        return
      }
      const payload = body as { action?: unknown; launch?: unknown; cdp?: unknown }
      const action = payload.action
      if (action !== 'login' && action !== 'logout') {
        json(res, 400, { error: 'action must be "login" or "logout"' })
        return
      }
      const result = await gatewayAuthAction(action, {
        launchClient: payload.launch === true,
        ...(typeof payload.cdp === 'string' && payload.cdp !== '' ? { cdpPort: payload.cdp } : {}),
      })
      json(res, result.actionOk ? 200 : 502, result)
    },
  })
}
