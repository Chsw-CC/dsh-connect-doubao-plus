/**
 * Gateway-to-CLI session handoff.
 *
 * The companion gateway's HTTP path can request the 1M context profile
 * (`model_config.memory_profile_key: "1m"`) and echoes the resulting
 * server-side `doubao_conversation_id` in its SSE stream. The Doubao CLI can
 * resume that exact numeric conversation id with `doubao --resume <id> -p ...`
 * while following the model last selected through the gateway.
 *
 * Model policy: EVERY model change is performed on the gateway path (which
 * carries the 1M profile); the CLI only follows — it never picks a different
 * model on its own. When the gateway's display model name is stored in the
 * handoff entry, the CLI resume declares that SAME `--model`, which was
 * verified to preserve a 10-turn / ~500K-char conversation's history.
 *
 * ACP `session/load` only accepts local UUIDs, not numeric conversation ids,
 * so `--resume` is the handoff route.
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

export interface HandoffEntry {
  conversationId: string
  /** CLI display name of the model last selected through the gateway. */
  model?: string
  updatedAt: number
}

export type HandoffMap = Record<string, HandoffEntry>

export function readHandoffMap(): HandoffMap {
  const file = handoffStateFile()
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: HandoffMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      // Legacy format stored a bare string conversation id.
      if (typeof v === 'string' && isServerConversationId(v)) {
        out[k] = { conversationId: v, updatedAt: 0 }
      } else if (v !== null && typeof v === 'object') {
        const entry = v as { conversationId?: unknown; model?: unknown; updatedAt?: unknown }
        if (typeof entry.conversationId === 'string' && isServerConversationId(entry.conversationId)) {
          out[k] = {
            conversationId: entry.conversationId,
            ...(typeof entry.model === 'string' && entry.model !== '' ? { model: entry.model } : {}),
            updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
          }
        }
      }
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
  model?: string,
): void {
  if (!isServerConversationId(serverConversationId)) return
  const file = handoffStateFile()
  const map = readHandoffMap()
  const previous = map[dshConversationId]
  map[dshConversationId] = {
    conversationId: serverConversationId,
    ...(model !== undefined && model !== '' ? { model } : previous?.model !== undefined ? { model: previous.model } : {}),
    updatedAt: Date.now(),
  }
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

/** Resolve the handoff entry bound to a DSH conversation. */
export function gatewayConversationFor(dshConversationId: string | undefined): HandoffEntry | undefined {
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
 * Continue a gateway-created 1M conversation through the CLI, following the
 * model last selected through the gateway (never choosing a new one).
 */
export function cliResumeConversation(
  serverConversationId: string,
  prompt: string,
  options: { model?: string; timeoutMs?: number } = {},
): CliResumeResult {
  if (!isServerConversationId(serverConversationId)) {
    return { ok: false, text: '', conversationId: serverConversationId, error: '无效的会话 ID' }
  }
  const exe = findCli()
  if (exe === undefined) {
    return { ok: false, text: '', conversationId: serverConversationId, error: '未找到豆包 CLI' }
  }
  const args = ['--resume', serverConversationId]
  // Follow the gateway's model; omit --model only when the gateway did not
  // report a display name (CLI then uses its own default).
  if (options.model !== undefined && options.model !== '') args.push('--model', options.model)
  args.push('-p', prompt, '--output-format', 'text')
  try {
    const raw = execFileSync(exe, args, {
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 43_200_000,
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024,
    })
    // Strip [cli-chat] logs and the `{"type":"session",...}` preamble line.
    const lines = raw.split('\n').filter((line) => {
      const trimmed = line.trim()
      return trimmed !== '' && !trimmed.startsWith('[cli-chat]') && !/^\{"type":"session"/.test(trimmed)
    })
    return { ok: true, text: lines.join('\n').trim(), conversationId: serverConversationId }
  } catch (error) {
    return { ok: false, text: '', conversationId: serverConversationId, error: (error as Error).message.slice(0, 300) }
  }
}
