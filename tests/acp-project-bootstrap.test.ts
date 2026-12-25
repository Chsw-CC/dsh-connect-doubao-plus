/**
 * Regression: ACP-created DSH conversations must be born inside the
 * `dsh-connect-doubao-plus` Doubao project.
 *
 * The CLI's ACP `session/new` has no project option, so the first turn of a
 * tracked conversation is bootstrapped through the companion HTTP gateway
 * (which binds project_id at creation) and echoed numeric conversation id is
 * handed off to `doubao --resume` on later turns.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AcpChatSession, acpStreamChat } from '../src/doubao-acp-chat.ts'
import { DoubaoUpstreamError } from '../src/doubao-upstream.ts'
import { gatewayConversationFor } from '../src/doubao-cli-handoff.ts'
import { __resetGatewayConfigCacheForTests } from '../src/doubao-gateway.ts'

const cleanup: Array<() => void> = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const fn of cleanup.splice(0)) fn()
})

function gatewaySse(conversationId: string, text: string): string {
  return [
    `data: ${JSON.stringify({ choices: [], doubao_conversation_id: conversationId })}`,
    '',
    `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop' }] })}`,
    '',
    'data: [DONE]',
    '',
  ].join('\n')
}

describe('ACP project bootstrap', () => {
  it('bootstraps the first turn through the gateway and remembers the project conversation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dbq-project-'))
    const prevProfile = process.env.USERPROFILE
    const prevConfig = process.env.DOUBAO_GW_CONFIG
    const gwFile = join(dir, 'doubao-gw.json')
    writeFileSync(gwFile, JSON.stringify({ url: 'http://127.0.0.1:18891', apiKey: 'sk-test-key' }), 'utf8')
    process.env.USERPROFILE = dir
    process.env.DOUBAO_GW_CONFIG = gwFile
    __resetGatewayConfigCacheForTests()
    cleanup.push(() => {
      if (prevProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevProfile
      if (prevConfig === undefined) delete process.env.DOUBAO_GW_CONFIG
      else process.env.DOUBAO_GW_CONFIG = prevConfig
      __resetGatewayConfigCacheForTests()
      rmSync(dir, { recursive: true, force: true })
    })

    const fetchMock = vi.fn(async () => new Response(gatewaySse('38461848839428610', '来自项目会话'), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await acpStreamChat(
      '你好',
      { modelKey: '9', conversationId: 'ds-proj-1', project: { projectId: '38437326922973186', projectName: 'dsh-connect-doubao-plus' } },
      DoubaoUpstreamError,
    )
    expect(result.text).toBe('来自项目会话')
    expect(result.conversationId).toBe('38461848839428610')
    expect(fetchMock).toHaveBeenCalled()
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/v1/chat/completions')
    expect(gatewayConversationFor('ds-proj-1')?.conversationId).toBe('38461848839428610')
    // Gateway response must have reached the gateway, not a CLI session.
    expect(readFileSync(join(dir, '.dsh', 'doubao-gateway-conversation.json'), 'utf8')).toContain('38461848839428610')
  })

  it('falls back to the native ACP session when the gateway is unreachable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dbq-acp-fallback-'))
    const prevProfile = process.env.USERPROFILE
    const prevConfig = process.env.DOUBAO_GW_CONFIG
    const gwFile = join(dir, 'doubao-gw.json')
    writeFileSync(gwFile, JSON.stringify({ url: 'http://127.0.0.1:1', apiKey: 'sk-test-key' }), 'utf8')
    process.env.USERPROFILE = dir
    process.env.DOUBAO_GW_CONFIG = gwFile
    __resetGatewayConfigCacheForTests()
    cleanup.push(() => {
      if (prevProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevProfile
      if (prevConfig === undefined) delete process.env.DOUBAO_GW_CONFIG
      else process.env.DOUBAO_GW_CONFIG = prevConfig
      __resetGatewayConfigCacheForTests()
      rmSync(dir, { recursive: true, force: true })
    })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    const { AcpClient } = await import('../src/doubao-acp.ts')
    const { fileURLToPath } = await import('node:url')
    const here = fileURLToPath(new URL('.', import.meta.url))
    const client = new AcpClient({
      exe: process.execPath,
      args: [join(here, 'fixtures', 'fake-acp-agent.mjs')],
      idleMs: 30_000,
      workspaceRoot: here,
      sessionMapPath: join(dir, '.fake-acp-sessions.json'),
      logger: () => {},
    })
    cleanup.push(() => { try { client.stop() } catch { /* already stopped */ } })
    const session = new AcpChatSession(client)
    const result = await acpStreamChat(
      '你好',
      { modelKey: '9', workDir: here, client, session, conversationId: 'ds-proj-fallback', project: { projectId: '38437326922973186', projectName: 'dsh-connect-doubao-plus' } },
      DoubaoUpstreamError,
    )
    expect(result.text).toBe('Hello from the fake agent.')
    expect(gatewayConversationFor('ds-proj-fallback')).toBeUndefined()
  })
})
