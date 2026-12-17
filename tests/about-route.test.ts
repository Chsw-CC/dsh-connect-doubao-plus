/**
 * The About tab's two server-side promises: the QR image route, and the copy
 * the tab shows.
 *
 * The image is read from the PACKAGE (`../docs/assets` relative to `lib/`), so
 * the failure this file is written to catch is the quiet one: a path that works
 * in the repo but not from the installed tarball, or a route that serves a
 * redirect/JSON instead of the PNG the `<img>` needs.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DOUBAO_QQ_GROUP_IMAGE_PATH,
  DOUBAO_QQ_GROUP_NUMBER,
  registerDoubaoAboutImageRoute,
  type WebServerLike,
} from '../src/doubao-status.ts'
import { DOUBAO_QQ_GROUP_NUMBER as CONTRACT_NUMBER } from '../src/client/contract.ts'
import { en, zh } from '../src/client/locales.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

const routes = new Map<string, Handler>()
const webServer: WebServerLike = {
  register(route) {
    routes.set(route.path, route.handler as Handler)
    return () => { routes.delete(route.path) }
  },
}

let home: string
let savedHome: string | undefined
let server: Server
let base: string

beforeEach(async () => {
  savedHome = process.env.HOME
  home = mkdtempSync(join(tmpdir(), 'dsh-doubao-about-'))
  process.env.HOME = home
  routes.clear()
  registerDoubaoAboutImageRoute({ webServer })
  server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    const handler = routes.get(path)
    if (handler === undefined) {
      res.writeHead(404).end()
      return
    }
    void handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(home, { recursive: true, force: true })
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  routes.clear()
})

describe('QQ group image route', () => {
  it('serves the PNG the About tab embeds', async () => {
    const response = await fetch(`${base}${DOUBAO_QQ_GROUP_IMAGE_PATH}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    const bytes = Buffer.from(await response.arrayBuffer())
    // PNG magic: a JSON error body or an HTML fallback would fail here, which is
    // exactly the breakage a `<img>` shows as a broken icon.
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect(bytes.length).toBeGreaterThan(10_000)
  })

  it('answers HEAD with headers and no body', async () => {
    const response = await fetch(`${base}${DOUBAO_QQ_GROUP_IMAGE_PATH}`, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect((await response.arrayBuffer()).byteLength).toBe(0)
  })

  it('refuses a non-GET method', async () => {
    const response = await fetch(`${base}${DOUBAO_QQ_GROUP_IMAGE_PATH}`, { method: 'POST' })
    expect(response.status).toBe(405)
  })
})

describe('About copy', () => {
  it('prints the same group number on both sides and in both languages', () => {
    // Two constants exist because the browser bundle must not import a server
    // module; this assertion is what keeps them from drifting apart.
    expect(CONTRACT_NUMBER).toBe(DOUBAO_QQ_GROUP_NUMBER)
    expect(DOUBAO_QQ_GROUP_NUMBER).toMatch(/^\d{6,12}$/)
    for (const table of [zh, en]) {
      expect(table['about.group.qrAlt']).toContain('{number}')
      expect(table['about.group.qrFailed']).toContain('{number}')
    }
  })

  it('names the repository the star button opens', () => {
    for (const table of [zh, en]) {
      expect(table['about.star.action'].length).toBeGreaterThan(0)
      expect(table['about.repo'].length).toBeGreaterThan(0)
    }
  })
})
