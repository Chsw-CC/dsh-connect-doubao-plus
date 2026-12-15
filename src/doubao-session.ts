/**
 * Conversation continuity.
 *
 * WHY. Until now every turn re-flattened the whole transcript into one prompt and
 * sent it as a brand-new conversation. That is stateless and honest, but it
 * degrades long chats: role prefixes blur into prose, and the server's own
 * context handling (memory, attachments, per-conversation state) never applies.
 *
 * Doubao expects the opposite: the client sends ONE new message plus the
 * `conversation_id` it got back on the previous turn. This module decides when a
 * request is a continuation of the previous one and what delta to send.
 *
 * HOW A SESSION IS RECOGNISED. The Harness is stateless — it hands over the full
 * transcript every time — so continuity has to be inferred. The rule: two
 * requests belong to one conversation when the FIRST message is identical and
 * the transcript has GROWN. That is exactly the shape of "the same chat, one
 * more turn". A fresh conversation reuses the same opening only if the user
 * literally starts a new chat with the same first message, in which case the
 * server-side conversation is a harmless extra (and is dropped on TTL).
 *
 * This is a heuristic, so it is deliberately conservative: any doubt (different
 * opening, same length, shorter transcript) starts a NEW conversation, which is
 * the behaviour this plugin had before and is never worse than a wrong reuse.
 *
 * @module dsh-connect-doubao-plus/session
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homeDir } from './doubao-profile.ts'

/** Minimal inbound message shape. */
export interface InboundMessage {
  role?: string
  content?: unknown
}

/** What we remember about one Doubao conversation. */
export interface SessionState {
  /** `conversation_id` the server assigned on the last turn. */
  conversationId: string
  /** How many inbound messages that turn had (including the reply it produced). */
  messageCount: number
  /** Epoch ms of the last use, for TTL. */
  at: number
  /**
   * Hash of the transcript prefix this binding was learned from.
   *
   * The opening-message key alone cannot tell "the same chat, one more turn"
   * from "a new chat that happens to start with the same words". On disk, where
   * a binding can outlive the process that learned it, that difference matters:
   * reusing a stranger's thread is worse than starting a new one. The hash is
   * over roles and text only, so no user content is stored.
   */
  prefixHash?: string
  /** How many leading messages `prefixHash` covers. */
  hashedCount?: number
  /**
   * Pool account this conversation last ran on.
   *
   * Routing affinity, not conversation state: it only lets the next turn start
   * on the same account, so the delta path can reuse the thread that account
   * already holds. Losing it costs one full-transcript re-upload, never a wrong
   * answer — which is why it rides on this table instead of a separate one.
   */
  accountId?: string
}

/**
 * A conversation nobody has touched for this long is dropped.
 *
 * Deliberately long: Doubao threads on the account live for weeks, and every
 * dropped id makes the next turn open a NEW conversation — re-uploading the
 * whole transcript instead of sending the delta, which is exactly what costs
 * quota. A stale id is safe to keep because a continuation the server rejects
 * (710020202) is re-issued as a fresh conversation within the same turn (see
 * the shim), so expiry only needs to bound staleness, not to prevent loops.
 */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Hard cap, so a long-lived host cannot grow this map without bound. */
export const SESSION_MAX_ENTRIES = 256

/** File the bindings are persisted to, under the plugin's own data dir. */
export const SESSION_BINDINGS_FILENAME = 'doubao-conversation-bindings.json'

/** Absolute path of the persisted bindings file. */
export function conversationBindingsPath(): string {
  return join(homeDir(), '.dsh', SESSION_BINDINGS_FILENAME)
}

/** Refuse a bindings file larger than this; it is a lookup table, not a log. */
const MAX_BINDINGS_FILE_BYTES = 2_000_000

/** A transcript prefix hash: roles and text only, never stored content. */
function prefixHashOf(messages: readonly InboundMessage[] | undefined, count: number): string | undefined {
  if (!Array.isArray(messages) || count <= 0) return undefined
  const hash = createHash('sha256')
  const end = Math.min(count, messages.length)
  for (let index = 0; index < end; index += 1) {
    const message = messages[index]
    const text = typeof message?.content === 'string'
      ? message.content
      : JSON.stringify(message?.content ?? '')
    hash.update(`${message?.role ?? ''}\u0000${text}\u0000`)
  }
  return hash.digest('hex')
}

/**
 * Stable key for a transcript's opening HUMAN turn.
 *
 * Keyed on the first `user` message rather than `messages[0]`: the Harness
 * usually opens with a system prompt that is IDENTICAL across unrelated chats,
 * so keying on it would collapse every conversation into one entry — and the
 * next turn would be appended to a stranger's thread.
 *
 * Hashed rather than stored: the key outlives a single request, and user text
 * has no business being held there.
 */
export function sessionKeyOf(messages: readonly InboundMessage[] | undefined): string | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const opening = messages.find((message) => message?.role === 'user') ?? messages[0]
  const text = typeof opening?.content === 'string'
    ? opening.content
    : JSON.stringify(opening?.content ?? '')
  if (!text) return undefined
  return createHash('sha256').update(`${opening?.role ?? 'user'}\u0000${text}`).digest('hex').slice(0, 32)
}

/**
 * Whether this request continues the remembered conversation.
 *
 * Requires a stored conversation id AND a strictly longer transcript. Equal
 * length is a RE-RUN of the same turn (a retry, or a regeneration), which must
 * not be appended to the server-side conversation as if it were new.
 */
export function isContinuation(
  messages: readonly InboundMessage[] | undefined,
  state: SessionState | undefined,
): state is SessionState {
  if (state === undefined) return false
  if (!Array.isArray(messages)) return false
  return messages.length > state.messageCount
}

/**
 * The messages a continuation must actually send.
 *
 * Everything before `messageCount` is already on the server. Slicing from the
 * INTENDED index to the end also covers the case where the Harness resent an
 * extra prior message.
 */
export function continuationDelta(
  messages: readonly InboundMessage[],
  state: SessionState,
): InboundMessage[] {
  const from = Math.min(Math.max(state.messageCount, 0), messages.length)
  return messages.slice(from)
}

/** Bounded, TTL'd store of conversation ids. */
export class ConversationStore {
  private readonly entries = new Map<string, SessionState>()
  private persistTimer: ReturnType<typeof setTimeout> | undefined
  private persistFailed = false

  constructor(
    private readonly ttlMs: number = SESSION_TTL_MS,
    private readonly maxEntries: number = SESSION_MAX_ENTRIES,
    private readonly filePath: string | undefined = undefined,
  ) {
    this.load()
  }

  /**
   * Get a binding, dropping it when the transcript prefix no longer matches.
   *
   * `messages` is optional so the in-memory unit tests keep their old shape;
   * the shim always passes it, which is what makes a persisted binding safe to
   * reuse after a restart.
   */
  get(key: string | undefined, now = Date.now(), messages?: readonly InboundMessage[]): SessionState | undefined {
    if (key === undefined) return undefined
    const state = this.entries.get(key)
    if (state === undefined) return undefined
    if (now - state.at > this.ttlMs) {
      this.entries.delete(key)
      this.persistSoon()
      return undefined
    }
    if (
      state.prefixHash !== undefined
      && state.hashedCount !== undefined
      && Array.isArray(messages)
    ) {
      if (messages.length < state.hashedCount || prefixHashOf(messages, state.hashedCount) !== state.prefixHash) {
        // Same opening words, different transcript: NOT this thread.
        this.entries.delete(key)
        this.persistSoon()
        return undefined
      }
    }
    return state
  }

  remember(
    key: string | undefined,
    conversationId: string,
    messageCount: number,
    now = Date.now(),
    messages?: readonly InboundMessage[],
    accountId?: string,
  ): void {
    if (key === undefined || conversationId === '') return
    const hashedCount = Array.isArray(messages) ? Math.min(Math.max(messageCount, 0), messages.length) : 0
    const prefixHash = hashedCount > 0 ? prefixHashOf(messages, hashedCount) : undefined
    // Re-insert instead of set: Map keeps an existing key's ORIGINAL position,
    // which would make the eviction order insertion-based rather than least-
    // recently-used — evicting a live session while stale ones sit at the end.
    this.entries.delete(key)
    this.entries.set(key, {
      conversationId,
      messageCount,
      at: now,
      ...(accountId !== undefined && accountId !== '' ? { accountId } : {}),
      ...(prefixHash !== undefined && hashedCount > 0 ? { prefixHash, hashedCount } : {}),
    })
    if (this.entries.size > this.maxEntries) {
      // Oldest-first eviction: Map preserves insertion order, and `remember`
      // re-inserts on every turn, so the front is the least recently written.
      for (const oldest of this.entries.keys()) {
        this.entries.delete(oldest)
        if (this.entries.size <= this.maxEntries) break
      }
    }
    this.persistSoon()
  }

  forget(key: string | undefined): void {
    if (key === undefined) return
    if (this.entries.delete(key)) this.persistSoon()
  }

  get size(): number {
    return this.entries.size
  }

  /** Write any pending change now. Safe to call when nothing is dirty. */
  flush(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    this.persist()
  }

  /** Debounced write: a turn updates one entry, and chat must not wait on disk. */
  private persistSoon(): void {
    if (this.filePath === undefined || this.persistTimer !== undefined) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      this.persist()
    }, 250)
    this.persistTimer.unref?.()
  }

  private persist(): void {
    if (this.filePath === undefined) return
    try {
      const bindings = [...this.entries.entries()].map(([key, state]) => ({
        key,
        conversationId: state.conversationId,
        messageCount: state.messageCount,
        at: state.at,
        ...(state.accountId !== undefined ? { accountId: state.accountId } : {}),
        ...(state.prefixHash !== undefined ? { prefixHash: state.prefixHash } : {}),
        ...(state.hashedCount !== undefined ? { hashedCount: state.hashedCount } : {}),
      }))
      const path = this.filePath
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ version: 1, bindings }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, path)
      this.persistFailed = false
    } catch (error) {
      try { rmSync(`${this.filePath}.${process.pid}.tmp`, { force: true }) } catch { /* best effort */ }
      if (!this.persistFailed) {
        this.persistFailed = true
        process.stderr.write(`[sessions] bindings not persisted: ${(error as Error).message}\n`)
      }
    }
  }

  /**
   * Load bindings saved by an earlier host process.
   *
   * A missing file is normal (first run). A corrupt or oversized one is
   * DISCARDED rather than fatal: continuity is an optimisation, and refusing to
   * start would trade a duplicate cloud conversation for a dead plugin.
   */
  private load(): void {
    const path = this.filePath
    if (path === undefined || !existsSync(path)) return
    try {
      if (statSync(path).size > MAX_BINDINGS_FILE_BYTES) throw new Error('bindings file exceeds the size cap')
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; bindings?: unknown }
      if (parsed.version !== 1 || !Array.isArray(parsed.bindings)) throw new Error('unexpected bindings shape')
      const now = Date.now()
      for (const raw of parsed.bindings.slice(0, this.maxEntries)) {
        if (raw === null || typeof raw !== 'object') continue
        const row = raw as Record<string, unknown>
        const key = row.key
        const conversationId = row.conversationId
        const messageCount = row.messageCount
        const at = row.at
        const accountId = typeof row.accountId === 'string' && row.accountId !== '' && row.accountId.length <= 128
          ? row.accountId
          : undefined
        if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) continue
        if (typeof conversationId !== 'string' || conversationId === '' || conversationId.length > 256) continue
        if (typeof messageCount !== 'number' || !Number.isSafeInteger(messageCount) || messageCount < 0) continue
        if (typeof at !== 'number' || !Number.isFinite(at) || now - at > this.ttlMs) continue
        const prefixHash = row.prefixHash
        const hashedCount = row.hashedCount
        const validHash = typeof prefixHash === 'string' && /^[a-f0-9]{64}$/.test(prefixHash)
          && typeof hashedCount === 'number' && Number.isSafeInteger(hashedCount) && hashedCount >= 0 && hashedCount <= messageCount
        this.entries.set(key, {
          conversationId,
          messageCount,
          at,
          ...(accountId !== undefined ? { accountId } : {}),
          ...(validHash ? { prefixHash: prefixHash as string, hashedCount: hashedCount as number } : {}),
        })
      }
    } catch (error) {
      this.entries.clear()
      process.stderr.write(`[sessions] bindings discarded: ${(error as Error).message}\n`)
    }
  }
}
