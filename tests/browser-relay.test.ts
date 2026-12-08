/**
 * The relay must submit through the official page and return the page's own
 * response, not synthesize a Node fetch. A fake CDP endpoint keeps that contract
 * testable without a Doubao account or network traffic.
 */
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { browserRelayChat, uploadImagesViaPage } from '../src/doubao-browser-relay.ts'

let server: Server | undefined
let wss: WebSocketServer | undefined

afterEach(async () => {
  wss?.close()
  if (server !== undefined) {
    await new Promise<void>(resolve => {
      server!.close(() => resolve())
      server!.closeAllConnections()
    })
  }
  server = undefined
  wss = undefined
})

describe('official browser relay', () => {
  it('types into the official composer and returns the captured response', async () => {
    const frames = [
      'id: 1\nevent: SSE_HEARTBEAT\ndata: {}\n\n',
      'id: 2\nevent: SSE_REPLY_END\ndata: {}\n\n',
    ].join('')
    let inserted = ''
    let keyUps = 0
    let readIndex = 0

    server = createServer((req, res) => {
      if (req.url !== '/json/list') { res.writeHead(404); res.end(); return }
      const address = server!.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{
        type: 'page',
        url: 'https://www.doubao.com/chat/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/`,
      }]))
    })
    wss = new WebSocketServer({ server })
    wss.on('connection', socket => {
      socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as {
          id?: number
          method?: string
          params?: Record<string, unknown>
        }
        const id = message.id
        if (id === undefined) return
        if (message.method === 'Runtime.evaluate') {
          socket.send(JSON.stringify({ id, result: { result: { value: true } } }))
          return
        }
        if (message.method === 'Input.insertText') {
          inserted = String(message.params?.text ?? '')
        }
        if (message.method === 'Fetch.takeResponseBodyAsStream') {
          socket.send(JSON.stringify({ id, result: { stream: 'stream-1' } }))
          return
        }
        if (message.method === 'IO.read') {
          const parts = frames.split('\n\n').filter(Boolean)
          const data = readIndex < parts.length ? parts[readIndex] + '\n\n' : ''
          const eof = readIndex >= parts.length - 1
          readIndex += 1
          socket.send(JSON.stringify({ id, result: { data, base64Encoded: false, eof } }))
          return
        }
        socket.send(JSON.stringify({ id, result: {} }))
        if (message.method === 'Input.dispatchKeyEvent' && message.params?.type === 'keyUp') {
          keyUps += 1
          if (keyUps === 1) {
            const requestId = 'chat-1'
            socket.send(JSON.stringify({
              method: 'Fetch.requestPaused',
              params: {
                requestId,
                responseStatusCode: 200,
                responseStatusText: 'OK',
                responseHeaders: [{ name: 'content-type', value: 'text/event-stream' }],
              },
            }))
          }
          return
        }
      })
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    const response = await browserRelayChat('只发这一句', { port, timeoutMs: 5000 })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(frames)
    expect(inserted).toBe('只发这一句')
    expect(response.headers.get('content-type')).toBe('text/event-stream')
  })

  /**
   * A relayed turn is returned as a live body, not a finished buffer: the old
   * implementation resolved only after the terminal SSE event, so every relayed
   * answer arrived as one blob at the end of a 14–18 s turn. Text the page has
   * already produced must reach the caller while the turn is still open.
   */
  it('delivers the page body before the terminal event arrives', async () => {
    const first = 'id: 1\nevent: SSE_HEARTBEAT\ndata: {}\n\n'
    const last = 'id: 2\nevent: SSE_REPLY_END\ndata: {}\n\n'
    let keyUps = 0
    let reads = 0
    let sawLast = false
    let releaseLast: (() => void) | undefined
    const gate = new Promise<void>(resolve => { releaseLast = resolve })

    server = createServer((req, res) => {
      if (req.url !== '/json/list') { res.writeHead(404); res.end(); return }
      const address = server!.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{
        type: 'page',
        url: 'https://www.doubao.com/chat/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/`,
      }]))
    })
    wss = new WebSocketServer({ server })
    wss.on('connection', socket => {
      socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as {
          id?: number
          method?: string
          params?: Record<string, unknown>
        }
        const id = message.id
        if (id === undefined) return
        if (message.method === 'Runtime.evaluate') {
          socket.send(JSON.stringify({ id, result: { result: { value: true } } }))
          return
        }
        if (message.method === 'Fetch.takeResponseBodyAsStream') {
          socket.send(JSON.stringify({ id, result: { stream: 'stream-live' } }))
          return
        }
        if (message.method === 'IO.read') {
          reads += 1
          if (reads === 1) {
            // One frame, no eof: the turn is demonstrably still open.
            socket.send(JSON.stringify({ id, result: { data: first, base64Encoded: false, eof: false } }))
            return
          }
          void gate.then(() => {
            sawLast = true
            socket.send(JSON.stringify({ id, result: { data: last, base64Encoded: false, eof: true } }))
          })
          return
        }
        socket.send(JSON.stringify({ id, result: {} }))
        if (message.method === 'Input.dispatchKeyEvent' && message.params?.type === 'keyUp') {
          keyUps += 1
          if (keyUps === 1) {
            socket.send(JSON.stringify({
              method: 'Fetch.requestPaused',
              params: {
                requestId: 'chat-live',
                responseStatusCode: 200,
                responseStatusText: 'OK',
                responseHeaders: [{ name: 'content-type', value: 'text/event-stream' }],
              },
            }))
          }
        }
      })
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    const response = await browserRelayChat('只看第一帧', { port, timeoutMs: 5000 })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const firstRead = await reader.read()
    expect(firstRead.done).toBe(false)
    expect(decoder.decode(firstRead.value)).toBe(first)
    // Proof of streaming: the terminal frame has not been served yet, so what
    // just arrived came out of an open turn rather than a buffered one.
    expect(reads).toBeGreaterThanOrEqual(1)
    expect(sawLast).toBe(false)

    releaseLast!()
    let rest = ''
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done === true) break
      rest += decoder.decode(chunk.value)
    }
    expect(rest).toBe(last)
  }, 20_000)

  it('cancels an in-flight upload batch and removes its unique temp file', async () => {
    const dropped: string[] = []
    server = createServer((req, res) => {
      if (req.url !== '/json/list') { res.writeHead(404); res.end(); return }
      const address = server!.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{
        type: 'page',
        url: 'https://www.doubao.com/chat/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/`,
      }]))
    })
    wss = new WebSocketServer({ server })
    wss.on('connection', socket => {
      socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as {
          id?: number
          method?: string
          params?: Record<string, any>
        }
        if (message.id === undefined) return
        if (message.method === 'Runtime.evaluate') {
          socket.send(JSON.stringify({ id: message.id, result: { result: { value: { x: 100, y: 100 } } } }))
          return
        }
        if (message.method === 'Input.dispatchDragEvent' && message.params?.type === 'drop') {
          const files = message.params.data?.files
          if (Array.isArray(files) && typeof files[0] === 'string') dropped.push(files[0])
          // Deliberately no Network.requestWillBeSent: the upload stays pending
          // until the client aborts it.
        }
        socket.send(JSON.stringify({ id: message.id, result: {} }))
      })
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const controller = new AbortController()
    const pending = uploadImagesViaPage([
      { bytes: new Uint8Array([1, 2, 3]), extension: 'png' },
      { bytes: new Uint8Array([4, 5, 6]), extension: 'png' },
    ], { port, timeoutMs: 5000, signal: controller.signal })
    for (let i = 0; i < 100 && dropped.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(dropped).toHaveLength(1)
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    // The second image never starts, and the first one's file is not left behind.
    expect(dropped).toHaveLength(1)
    expect(existsSync(dropped[0]!)).toBe(false)
  }, 10_000)
})
