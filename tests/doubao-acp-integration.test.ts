/**
 * Integration tests for the native ACP transport against a fake ACP agent
 * subprocess (tests/fixtures/fake-acp-agent.mjs). Exercises the real JSON-RPC
 * stdio lifecycle, line framing, streaming updates, and cancellation that the
 * unit tests in doubao-acp.test.ts mock out. No real Doubao CLI or account.
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

import { AcpClient } from '../src/doubao-acp.ts'
import { AcpChatSession, acpStreamChat } from '../src/doubao-acp-chat.ts'
import { DoubaoUpstreamError } from '../src/doubao-upstream.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const FAKE_AGENT = join(here, 'fixtures', 'fake-acp-agent.mjs')

function makeClient(env: Record<string, string> = {}): AcpClient {
  return new AcpClient({
    exe: process.execPath,
    args: [FAKE_AGENT],
    idleMs: 30_000,
    workspaceRoot: here,
    sessionMapPath: join(here, `.fake-acp-sessions-${process.pid}.json`),
    logger: () => {},
    env,
  })
}

const liveClients: AcpClient[] = []
afterEach(() => {
  for (const c of liveClients) {
    try { c.stop() } catch { /* already stopped */ }
  }
  liveClients.length = 0
})

describe('acpStreamChat against a fake agent', () => {
  it('runs a full streaming turn and assembles the reply', async () => {
    const client = makeClient()
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const textChunks: string[] = []
    const thinkChunks: string[] = []
    let accepted = false
    let turnIds: { conversationId?: string } | undefined

    const result = await acpStreamChat(
      '你好',
      {
        modelKey: '9',
        reasoningLevel: 'high',
        workDir: here,
        client,
        session,
        callbacks: {
          onAccepted: () => { accepted = true },
          onTurnIds: (ids) => { turnIds = ids },
          onText: (delta) => { textChunks.push(delta) },
          onThinking: (delta) => { thinkChunks.push(delta) },
        },
      },
      DoubaoUpstreamError,
    )

    expect(result.text).toBe('Hello from the fake agent.')
    expect(result.reasoningText).toBe('thinking… ')
    expect(result.thinking).toBe(true)
    expect(result.conversationId).toBe('fake-session-1')
    expect(textChunks.join('')).toBe('Hello from the fake agent.')
    expect(thinkChunks.join('')).toBe('thinking… ')
    expect(accepted).toBe(true)
    expect(turnIds?.conversationId).toBe('fake-session-1')
  })

  it('reuses the session across turns (memory)', async () => {
    const client = makeClient()
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const opts = { modelKey: '9', workDir: here, client, session }
    const first = await acpStreamChat('first', opts, DoubaoUpstreamError)
    const second = await acpStreamChat('second', opts, DoubaoUpstreamError)
    expect(first.conversationId).toBe('fake-session-1')
    expect(second.conversationId).toBe('fake-session-1')
    expect(second.text).toBe('Hello from the fake agent.')
  })

  it('rejects an empty prompt before spawning work', async () => {
    const client = makeClient()
    liveClients.push(client)
    const session = new AcpChatSession(client)
    await expect(
      acpStreamChat('   ', { modelKey: '9', workDir: here, client, session }, DoubaoUpstreamError),
    ).rejects.toThrow(DoubaoUpstreamError)
  })

  it('cancels an in-flight turn when the signal aborts', async () => {
    const client = makeClient({ FAKE_ACP_SLOW: '1' })
    // The slow fake delays each chunk; aborting mid-turn must cancel and stop.
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const controller = new AbortController()
    const promise = acpStreamChat(
      'slow',
      { modelKey: '9', workDir: here, client, session, signal: controller.signal },
      DoubaoUpstreamError,
    )
    setTimeout(() => controller.abort(), 30)
    // The fake agent stops emitting on cancel; the turn ends without a hard
    // error (it resolves with whatever arrived, possibly empty).
    await expect(promise).resolves.toMatchObject({ text: expect.any(String) })
  }, 15_000)
})

describe('AcpClient lifecycle against a fake agent', () => {
  it('initializes, lists models, and stops cleanly', async () => {
    const client = makeClient()
    liveClients.push(client)
    await client.ensureStarted()
    expect(client.agent).toMatchObject({ name: 'fake-doubao' })
    const models = await client.listModels(here)
    expect(models.map((m) => m.modelId)).toContain('9')
    expect(models.map((m) => m.modelId)).toContain('person-deepseek-v4.1-flash')
    client.stop()
    expect(client.running).toBe(false)
  })
})
