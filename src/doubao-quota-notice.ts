/**
 * Doubao reports a spent allowance as an ordinary assistant reply.
 *
 * The exact shape (monthly / weekly / daily, optional return time, then only
 * upgrade offers) is adapted from `magpie-community/plugins`'s
 * `packages/doubao-work/doubao.mjs` (spentNotice / maySpend, MIT). The match is
 * deliberately narrow: an answer that merely mentions quota is still an answer.
 * Treating the notice as text would make a spent account look healthy and invite
 * the next request into the same wall.
 */

const SPENT_HEADS = ['本月', '本周', '今日', '今天'].map((prefix) => `${prefix}额度已用完`)
const SPENT = /^(本月|本周|今日|今天)额度已用完(?:[，,]\s*(下个月|下月|下周|明天|明日)恢复为你服务)?[。！!.]?/
const SPENT_MAX = 160
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
/** Stop an account without a stated reset for at least a minute. */
export const QUOTA_NOTICE_BACKOFF_MS = 60_000

export interface SpentNotice {
  /** Doubao's notice with line breaks collapsed to spaces. */
  words: string
  /** Stated return window, or an empty string when absent. */
  when: string
  /** Start of the stated return window on Beijing's clock, in epoch ms. */
  resetsAt?: number
}

/**
 * Epoch ms for the notice's stated recovery window on Beijing's clock (UTC+8,
 * no DST). Undefined for an absent/unrecognised window or one already elapsed.
 */
export function quotaResetAt(when: string, now: number = Date.now()): number | undefined {
  const d = new Date(now + BEIJING_OFFSET_MS)
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth()
  const day = d.getUTCDate()
  let at: number | undefined
  if (when === '下个月' || when === '下月') at = Date.UTC(y, m + 1, 1) - BEIJING_OFFSET_MS
  else if (when === '明天' || when === '明日') at = Date.UTC(y, m, day + 1) - BEIJING_OFFSET_MS
  else if (when === '下周') at = Date.UTC(y, m, day + 7 - ((d.getUTCDay() + 6) % 7)) - BEIJING_OFFSET_MS
  return at !== undefined && at > now ? at : undefined
}

/**
 * Read a whole reply as the spent-allowance notice, or undefined when it is an
 * answer. Only the notice head and trailing upgrade offers qualify; anything
 * else is ordinary content and must reach the user.
 */
export function spentNotice(text: string, now: number = Date.now()): SpentNotice | undefined {
  const t = String(text ?? '').trim()
  if (t === '' || t.length > SPENT_MAX) return undefined
  const match = t.match(SPENT)
  if (!match) return undefined
  const rest = t.slice(match[0].length).split(/[。！!\n]+/).map((line) => line.trim()).filter(Boolean)
  if (!rest.every((line) => line.startsWith('升级') && line.length <= 30)) return undefined
  const resetsAt = quotaResetAt(match[2] ?? '', now)
  return {
    words: t.replace(/\s*\n\s*/g, ' '),
    when: match[2] ?? '',
    ...(resetsAt === undefined ? {} : { resetsAt }),
  }
}

/**
 * Whether a reply still growing could become the notice. Live streams hold only
 * these prefixes back; as soon as the text diverges it is released as prose.
 */
export function mayBeSpentNotice(text: string): boolean {
  const t = String(text ?? '').trimStart()
  if (t === '') return true
  if (SPENT_HEADS.some((head) => head.startsWith(t))) return true
  return SPENT_HEADS.some((head) => t.startsWith(head)) && t.length <= SPENT_MAX
}

/** Delay before the account may transmit again after this notice. */
export function quotaNoticeBackoffMs(notice: SpentNotice, now: number = Date.now()): number {
  if (notice.resetsAt === undefined) return QUOTA_NOTICE_BACKOFF_MS
  return Math.max(1_000, notice.resetsAt - now)
}
