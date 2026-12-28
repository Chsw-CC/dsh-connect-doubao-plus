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
import { AcpChatSession, ACP_TURN_HARD_MS, ACP_TURN_IDLE_MS, acpStreamChat } from '../src/doubao-acp-chat.ts'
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
    // The slow fake delays each chunk; aborting mid-turn must cancel the CLI turn
    // and surface an interruption (CodeRabbit: a cancelled turn is not a success).
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const controller = new AbortController()
    const promise = acpStreamChat(
      'slow',
      { modelKey: '9', workDir: here, client, session, signal: controller.signal },
      DoubaoUpstreamError,
    )
    setTimeout(() => controller.abort(), 30)
    await expect(promise).rejects.toThrow(DoubaoUpstreamError)
  }, 15_000)

  it('keeps the Doubao session alive after an interrupted turn', async () => {
    const client = makeClient({ FAKE_ACP_SLOW: '1' })
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const opts = { modelKey: '9', workDir: here, client, session, conversationId: 'interrupted-chat' }
    const controller = new AbortController()
    const promise = acpStreamChat('slow', { ...opts, signal: controller.signal }, DoubaoUpstreamError)
    setTimeout(() => controller.abort(), 30)
    await expect(promise).rejects.toThrow(DoubaoUpstreamError)
    // The next turn must resume the same CLI session instead of opening a new one.
    expect(client.getSession(`${here}|9|interrupted-chat`)).toBe('fake-session-1')
  }, 15_000)

  it('allows long agent turns beyond the old 600s ceiling', () => {
    expect(ACP_TURN_HARD_MS).toBeGreaterThanOrEqual(12 * 60 * 60 * 1000)
    expect(ACP_TURN_IDLE_MS).toBeGreaterThanOrEqual(30 * 60 * 1000)
  })

  it('surfaces tool and plan steps as reasoning lines mid-turn', async () => {
    // Reference: magpie-doubao-work-auth shows every step. The CLI's tool
    // updates must reach the client as reasoning-panel lines (and renew the
    // idle watchdogs), while the answer text itself stays untouched.
    const client = makeClient({ FAKE_ACP_TOOL: '1' })
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const thinkChunks: string[] = []
    const textChunks: string[] = []
    const events: string[] = []
    // The fake agent holds the answer until `test/release`, so the test can
    // prove the step arrives DURING the turn: if an implementation buffered
    // steps to the end, `stepSeen` would never resolve before the answer and
    // the text assertion below would fail.
    // Wait for ALL THREE step kinds (tool start 🔧, tool done ✅, plan 📋)
    // before releasing the answer: an implementation that buffers the done /
    // plan steps until after the answer must fail here, not slip through the
    // end-of-turn assertions (CodeRabbit full-review round 7).
    const seenSteps = { start: false, done: false, plan: false }
    let markStepsSeen: (() => void) | undefined
    const stepsSeen = new Promise<void>((resolve) => { markStepsSeen = resolve })
    const maybeResolveSteps = (): void => {
      if (seenSteps.start && seenSteps.done && seenSteps.plan) markStepsSeen?.()
    }
    const turn = acpStreamChat(
      'run it',
      {
        modelKey: '9',
        workDir: here,
        client,
        session,
        callbacks: {
          onThinking: (delta) => {
            thinkChunks.push(delta)
            if (delta.includes('🔧')) seenSteps.start = true
            if (delta.includes('✅')) seenSteps.done = true
            if (delta.includes('📋')) seenSteps.plan = true
            maybeResolveSteps()
          },
          onText: (delta) => { textChunks.push(delta) },
          onEvent: (event) => { events.push(event) },
        },
      },
      DoubaoUpstreamError,
    )
    await stepsSeen
    // All three step kinds are visible while the answer is still held back.
    expect(textChunks).toHaveLength(0)
    client.notify('test/release', {})
    const result = await turn
    const steps = thinkChunks.join('')
    expect(steps).toContain('🔧 工具执行中：Bash')
    expect(steps).toContain('✅ 工具完成：Bash')
    expect(steps).toContain('📋 计划更新（2 项）')
    // The repeated in_progress update must not duplicate the step line.
    expect(steps.split('🔧 工具执行中：Bash')).toHaveLength(2)
    expect(events).toContain('[acp] tool_call')
    // The answer itself is untouched by the step lines.
    expect(result.text).toBe('Hello from the fake agent.')
    // Steps accumulate into reasoningText as well, so the returned result
    // matches what streamed live (CodeRabbit full-review round 4).
    expect(result.reasoningText).toContain('thinking… ')
    expect(result.reasoningText).toContain('🔧 工具执行中：Bash')
    expect(result.reasoningText).toContain('✅ 工具完成：Bash')
    expect(result.reasoningText).toContain('📋 计划更新（2 项）')
  })

  it('does not abort a silent in-flight turn on the client idle watchdog', async () => {
    // A 100ms idle window expires many times during a 700ms silent generation.
    // The client's idle watchdog must reclaim only UNUSED subprocesses, never
    // reject an in-flight session/prompt RPC.
    const client = new AcpClient({
      exe: process.execPath,
      args: [FAKE_AGENT],
      idleMs: 100,
      workspaceRoot: here,
      sessionMapPath: join(here, `.fake-acp-sessions-silent-${process.pid}.json`),
      logger: () => {},
      env: { FAKE_ACP_SILENT_MS: '700' },
    })
    liveClients.push(client)
    await client.ensureStarted()
    const { sessionId } = await client.newSession(here)
    // timeoutMs=0 disables the RPC timer; the 100ms client idle window still
    // expires several times while the fake agent stays silent for 700ms.
    const result = await client.prompt(sessionId, 'silent', 0)
    expect(result.stopReason).toBe('end_turn')
  })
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
