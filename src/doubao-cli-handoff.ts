/**
 * Gateway-to-CLI session handoff.
 *
 * The companion gateway's HTTP path can request the 1M context profile
 * (`model_config.memory_profile_key: "1m"`) and now echoes the resulting
 * server-side `doubao_conversation_id` in its SSE stream. The Doubao CLI can
 * resume that exact numeric conversation id with `doubao --resume <id> -p ...`
 * WITHOUT declaring `--model`, preserving the server-side history and profile.
 *
 * This module persists the mapping (DSH conversation id -> server-side
 * conversation id) and performs the CLI resume turn. It is deliberately
 * isolated from the normal ACP session manager: ACP `session/load` only
 * accepts local UUIDs, not numeric conversation ids, while `--resume` accepts
 * the numeric id directly.
 *
 * @module dsh-connect-doubao-plus/cli-handoff
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { findCli } from './doubao-acp.ts'
import { homeDir } from './doubao-profile.ts'

/** Numeric conversation ids the Doubao IM backend assigns (e.g. 38461881193422082). */
export function isServerConversationId(id: string | undefined): boolean {
  return typeof id === 'string' && /^\d{10,}$/.test(id)
}

export function handoffStateFile(): string {
  return `${homeDir()}/.dsh/doubao-gateway-conversation.json`
}

export type HandoffMap = Record<string, string>

export function readHandoffMap(): HandoffMap {
  const file = handoffStateFile()
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: HandoffMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && isServerConversationId(v)) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

/** Remember that `dshConversationId` is backed by `serverConversationId`. */
export function rememberGatewayConversation(
  dshConversationId: string,
  serverConversationId: string,
): void {
  if (!isServerConversationId(serverConversationId)) return
  const file = handoffStateFile()
  const map = readHandoffMap()
  map[dshConversationId] = serverConversationId
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(map, null, 2) + '\n', 'utf8')
}

/** Remove the handoff binding for a DSH conversation. */
export function forgetGatewayConversation(dshConversationId: string): void {
  const map = readHandoffMap()
  if (!(dshConversationId in map)) return
  delete map[dshConversationId]
  const file = handoffStateFile()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(map, null, 2) + '\n', 'utf8')
}

/** Resolve the server-side conversation id bound to a DSH conversation. */
export function gatewayConversationFor(dshConversationId: string | undefined): string | undefined {
  if (dshConversationId === undefined) return undefined
  return readHandoffMap()[dshConversationId]
}

export interface CliResumeResult {
  ok: boolean
  text: string
  conversationId: string
  error?: string
}

/**
 * Continue a gateway-created 1M conversation through the CLI.
 * Deliberately does NOT pass `--model`: the CLI uses its default model and
 * leaves the server-side conversation profile intact (verified live with
 * DeepSeek V4.1 Flash on a 250K-char session).
 */
export function cliResumeConversation(
  serverConversationId: string,
  prompt: string,
  options: { timeoutMs?: number } = {},
): CliResumeResult {
  if (!isServerConversationId(serverConversationId)) {
    return { ok: false, text: '', conversationId: serverConversationId, error: '无效的会话 ID' }
  }
  const exe = findCli()
  if (exe === undefined) {
    return { ok: false, text: '', conversationId: serverConversationId, error: '未找到豆包 CLI' }
  }
  try {
    const raw = execFileSync(
      exe,
      ['--resume', serverConversationId, '-p', prompt, '--output-format', 'text'],
      {
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 600_000,
        windowsHide: true,
        maxBuffer: 20 * 1024 * 1024,
      },
    )
    // The CLI prints one `{"type":"session","session_id":"..."}` line before
    // the answer text on stdout; strip [cli-chat] logs and the session line.
    const lines = raw.split('\n').filter((line) => {
      const trimmed = line.trim()
      return trimmed !== '' && !trimmed.startsWith('[cli-chat]') && !/^\{"type":"session"/.test(trimmed)
    })
    return { ok: true, text: lines.join('\n').trim(), conversationId: serverConversationId }
  } catch (error) {
    return { ok: false, text: '', conversationId: serverConversationId, error: (error as Error).message.slice(0, 300) }
  }
}
