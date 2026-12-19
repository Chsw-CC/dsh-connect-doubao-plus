/**
 * Multi-account registry.
 *
 * The plugin grew up on ONE sealed session. That is still the fallback, but the
 * card now supports several accounts, a pool the request path may switch
 * through when one runs out of quota, and an explicit export/import format.
 *
 * Storage split, on purpose:
 *
 *  - Metadata and sealed sessions live in `~/.dsh/doubao-accounts.json`
 *    (0600, atomic replace). Each session is sealed with the same DPAPI /
 *    AES-256-GCM primitive as the single-session file, so a copied file is
 *    useless on another machine — unlike `dsh-doubao-dock`, which keeps
 *    plaintext cookies in `state.json`.
 *  - The legacy `doubao-credentials-browser.dpapi` is mirrored on sign-in and
 *    read as a fallback, which keeps `doctor` and a fresh install working and
 *    makes the upgrade lossless.
 *
 * Export is the ONE place plaintext leaves the process. An encrypted export
 * would be portable only with a user password, and the dock's format (which
 * this mirrors) is a plain JSON backup. The card labels it accordingly and the
 * file is written by the browser, not by the server.
 *
 * @module dsh-connect-doubao-plus/accounts
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homeDir } from './doubao-profile.ts'
import {
  CORE_AUTH_COOKIE_NAMES,
  loadBrowserCredentials,
  sealAccountSecret,
  sealAccountSecrets,
  setActiveCredentialProvider,
  unsealAccountSecret,
  unsealAccountSecrets,
  type DoubaoCredentials,
} from './doubao-auth.ts'
import { fetchAccountIdentity } from './doubao-upstream.ts'
import { recordActivity } from './doubao-activity.ts'

export type AccountSource = 'browser' | 'import' | 'legacy'

export interface StoredAccount {
  id: string
  label: string
  userId: string | null
  nickname: string | null
  createdAt: number
  source: AccountSource
  /** Empty when the server rejected this session; the row is kept for its label. */
  sealed: string
  savedAt: number
}

interface Registry {
  version: 1
  activeAccountId: string | null
  autoSwitch: boolean
  poolIds: string[]
  accounts: StoredAccount[]
}

export interface AccountView {
  id: string
  label: string
  nickname: string | null
  userId: string | null
  createdAt: number
  source: AccountSource
  active: boolean
  inPool: boolean
  signedIn: boolean
}

export interface AccountListView {
  ok: boolean
  accounts: AccountView[]
  activeAccountId: string | null
  autoSwitch: boolean
  poolIds: string[]
  error?: string
}

export interface AccountCandidate {
  id: string
  label: string
  credentials: DoubaoCredentials
}

export interface AccountBackupEntry {
  label: string
  header: string
  pairs: Array<[string, string]>
  savedAt: number
  userId: string | null
  nickname: string | null
}

export interface AccountBackup {
  format: 'dsh-connect-doubao-plus.accounts'
  version: 1
  exportedAt: number
  accounts: AccountBackupEntry[]
}

export interface ImportResult {
  ok: boolean
  added: number
  updated: number
  failed: Array<{ label: string; reason: string }>
  error?: string
}

const ACCOUNTS_VERSION = 1
const MAX_ACCOUNTS = 20
const MAX_REGISTRY_BYTES = 4_000_000
const MAX_BACKUP_BYTES = 2 * 1024 * 1024
const CREDENTIAL_TTL_MS = 10 * 60 * 1000
const FAILURE_TTL_MS = 15_000
const MAX_LABEL = 40

interface CachedCredential {
  at: number
  ttlMs: number
  credentials: DoubaoCredentials
}

let registryCache: { at: number; mtimeMs: number; registry: Registry | undefined; error: string | undefined } | undefined
const credentialCache = new Map<string, CachedCredential>()
let installed = false

function registryPath(): string {
  return join(homeDir(), '.dsh', 'doubao-accounts.json')
}

function emptyRegistry(): Registry {
  return { version: ACCOUNTS_VERSION, activeAccountId: null, autoSwitch: false, poolIds: [], accounts: [] }
}

function isPairArray(value: unknown): value is Array<[string, string]> {
  return Array.isArray(value) && value.every((entry) =>
    Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string')
}

function validateRegistry(value: unknown): Registry {
  if (typeof value !== 'object' || value === null) throw new Error('账号文件不是对象')
  const raw = value as Partial<Registry>
  if (raw.version !== ACCOUNTS_VERSION) throw new Error(`账号文件版本不支持（${String(raw.version)}）`)
  if (!Array.isArray(raw.accounts)) throw new Error('账号文件缺少 accounts')
  if (raw.accounts.length > MAX_ACCOUNTS) throw new Error('账号数量超过上限')
  const accounts: StoredAccount[] = []
  for (const entry of raw.accounts) {
    if (typeof entry !== 'object' || entry === null) continue
    const account = entry as Partial<StoredAccount>
    if (typeof account.id !== 'string' || account.id === '') continue
    accounts.push({
      id: account.id,
      label: typeof account.label === 'string' && account.label.trim() !== ''
        ? account.label.slice(0, MAX_LABEL)
        : '豆包账号',
      userId: typeof account.userId === 'string' && account.userId !== '' ? account.userId : null,
      nickname: typeof account.nickname === 'string' && account.nickname !== '' ? account.nickname : null,
      createdAt: typeof account.createdAt === 'number' ? account.createdAt : Date.now(),
      source: account.source === 'import' || account.source === 'legacy' ? account.source : 'browser',
      sealed: typeof account.sealed === 'string' ? account.sealed : '',
      savedAt: typeof account.savedAt === 'number' ? account.savedAt : Date.now(),
    })
  }
  const ids = new Set(accounts.map((account) => account.id))
  const active = typeof raw.activeAccountId === 'string' && ids.has(raw.activeAccountId)
    ? raw.activeAccountId
    : accounts[0]?.id ?? null
  const poolIds = Array.isArray(raw.poolIds)
    ? [...new Set(raw.poolIds.filter((id): id is string => typeof id === 'string' && ids.has(id)))]
    : []
  const autoSwitch = raw.autoSwitch === true && poolIds.length > 0
  return { version: ACCOUNTS_VERSION, activeAccountId: active, autoSwitch, poolIds, accounts }
}

function readRegistry(force = false): { ok: true; registry: Registry | undefined } | { ok: false; error: string } {
  const path = registryPath()
  if (!existsSync(path)) {
    registryCache = undefined
    return { ok: true, registry: undefined }
  }
  try {
    const stat = statSync(path)
    if (!force && registryCache !== undefined && registryCache.mtimeMs === stat.mtimeMs && registryCache.at > 0) {
      if (registryCache.error !== undefined) return { ok: false, error: registryCache.error }
      return { ok: true, registry: registryCache.registry }
    }
    if (stat.size > MAX_REGISTRY_BYTES) throw new Error('账号文件超过 4 MB，已停止加载以保护原文件')
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    const registry = validateRegistry(parsed)
    registryCache = { at: Date.now(), mtimeMs: stat.mtimeMs, registry, error: undefined }
    return { ok: true, registry }
  } catch (error: unknown) {
    const message = `账号文件无法读取：${(error as Error).message}。为保护原数据已停止加载，请备份后修复 ${path}`
    registryCache = { at: Date.now(), mtimeMs: -1, registry: undefined, error: message }
    return { ok: false, error: message }
  }
}

function writeRegistry(registry: Registry): { ok: true } | { ok: false; error: string } {
  if (registry.accounts.length > MAX_ACCOUNTS) {
    return { ok: false, error: `最多保存 ${MAX_ACCOUNTS} 个账号` }
  }
  const payload = JSON.stringify({ ...registry, version: ACCOUNTS_VERSION })
  if (Buffer.byteLength(payload, 'utf8') > MAX_REGISTRY_BYTES) {
    return { ok: false, error: '账号文件超过 4 MB，拒绝写入' }
  }
  try {
    mkdirSync(join(homeDir(), '.dsh'), { recursive: true, mode: 0o700 })
    const temp = `${registryPath()}.${process.pid}.tmp`
    writeFileSync(temp, payload, { mode: 0o600 })
    renameSync(temp, registryPath())
    const stat = statSync(registryPath())
    registryCache = { at: Date.now(), mtimeMs: stat.mtimeMs, registry, error: undefined }
    credentialCache.clear()
    return { ok: true }
  } catch (error: unknown) {
    return { ok: false, error: `账号文件写入失败：${(error as Error).message}` }
  }
}

/**
 * Turn an opened blob into a usable session, or `undefined` when it is not one.
 *
 * Split out of {@link unsealSession} so the batched path below can apply exactly
 * the same validation to a plaintext it did not unseal itself. Keeping one
 * decoder is what stops "opened but incomplete" from meaning two different
 * things on the single and batched paths.
 */
function decodeSession(plaintext: Buffer): DoubaoCredentials | undefined {
  try {
    const parsed = JSON.parse(plaintext.toString('utf8')) as {
      header?: unknown
      pairs?: unknown
    }
    if (typeof parsed.header !== 'string' || !isPairArray(parsed.pairs)) return undefined
    const pairs = new Map(parsed.pairs)
    if (CORE_AUTH_COOKIE_NAMES.some((name) => !pairs.get(name))) return undefined
    return { ok: true, header: parsed.header, pairs }
  } catch {
    return undefined
  }
}

function unsealSession(account: StoredAccount): DoubaoCredentials | undefined {
  if (account.sealed === '') return undefined
  try {
    return decodeSession(unsealAccountSecret(Buffer.from(account.sealed, 'base64')))
  } catch {
    return undefined
  }
}

function credentialsFromPairs(pairs: Map<string, string>): DoubaoCredentials {
  const header = [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  return { ok: true, header, pairs }
}

function failure(reason: string): DoubaoCredentials {
  return { ok: false, header: '', pairs: new Map(), reason }
}

function accountLabel(account: StoredAccount): string {
  return account.label
}

/** Cached per-account unseal; a switch must not pay DPAPI again. */
function credentialsFor(account: StoredAccount, force = false): DoubaoCredentials {
  const cached = credentialCache.get(account.id)
  if (!force && cached !== undefined && Date.now() - cached.at < cached.ttlMs) return cached.credentials
  const credentials = unsealSession(account) ?? failure(
    `账号「${accountLabel(account)}」的登录已失效，请在豆包卡片里重新登录，或切换到其他账号。`,
  )
  credentialCache.set(account.id, {
    at: Date.now(),
    ttlMs: credentials.ok ? CREDENTIAL_TTL_MS : FAILURE_TTL_MS,
    credentials,
  })
  return credentials
}

function isFresh(accountId: string): boolean {
  const cached = credentialCache.get(accountId)
  return cached !== undefined && Date.now() - cached.at < cached.ttlMs
}

/**
 * Fill the credential cache for several accounts with ONE unseal.
 *
 * `credentialsFor` already caches per account, so a steady state costs nothing.
 * The cost this removes is the cold one: the first turn after a restart, an
 * export, or the accounts panel's 「刷新额度」 used to open every pool member
 * with its own PowerShell child, and on Windows each of those blocks the event
 * loop for the whole spawn. Reading a roster is a loop over accounts by nature,
 * so it should be one process, not one per account.
 *
 * Only accounts whose cache entry has expired are opened, so calling this before
 * every roster read stays free — and a blob that does not open is cached as the
 * same failure `credentialsFor` would have produced, TTL included.
 */
function warmCredentials(accounts: readonly StoredAccount[], force = false): void {
  const pending = accounts.filter((account) => account.sealed !== '' && (force || !isFresh(account.id)))
  if (pending.length === 0) return
  const opened = unsealAccountSecrets(pending.map((account) => Buffer.from(account.sealed, 'base64')))
  pending.forEach((account, index) => {
    const plaintext = opened[index]
    const credentials = plaintext === undefined
      ? undefined
      : decodeSession(plaintext)
    const value = credentials ?? failure(
      `账号「${accountLabel(account)}」的登录已失效，请在豆包卡片里重新登录，或切换到其他账号。`,
    )
    credentialCache.set(account.id, {
      at: Date.now(),
      ttlMs: value.ok ? CREDENTIAL_TTL_MS : FAILURE_TTL_MS,
      credentials: value,
    })
  })
}

/**
 * Warm the cache for every signed-in account.
 *
 * Exported for the accounts panel, whose 「刷新额度」 walks the whole list: doing
 * the unseal up front turns N blocking child processes into one, and the loop
 * below then reads straight from the cache.
 */
export function prefetchAccountCredentials(): void {
  const read = readRegistry()
  if (!read.ok || read.registry === undefined) return
  warmCredentials(read.registry.accounts)
}

/** Test hook / explicit refresh. */
export function invalidateAccountCredentialCache(): void {
  credentialCache.clear()
}

export function listAccounts(): AccountListView {
  const read = readRegistry()
  if (!read.ok) {
    return { ok: false, accounts: [], activeAccountId: null, autoSwitch: false, poolIds: [], error: read.error }
  }
  const registry = read.registry
  if (registry === undefined) {
    return { ok: true, accounts: [], activeAccountId: null, autoSwitch: false, poolIds: [] }
  }
  return {
    ok: true,
    accounts: registry.accounts.map((account) => ({
      id: account.id,
      label: account.label,
      nickname: account.nickname,
      userId: account.userId,
      createdAt: account.createdAt,
      source: account.source,
      active: account.id === registry.activeAccountId,
      inPool: registry.poolIds.includes(account.id),
      signedIn: account.sealed !== '',
    })),
    activeAccountId: registry.activeAccountId,
    autoSwitch: registry.autoSwitch,
    poolIds: registry.poolIds,
  }
}

export function activeAccountId(): string | null {
  const read = readRegistry()
  return read.ok ? read.registry?.activeAccountId ?? null : null
}

export function autoSwitchEnabled(): boolean {
  const read = readRegistry()
  return read.ok && read.registry?.autoSwitch === true
}

export function poolAccountIds(): string[] {
  const read = readRegistry()
  return read.ok ? read.registry?.poolIds ?? [] : []
}

/**
 * The active account's session.
 *
 * `undefined` means "no registry yet, use the legacy single session"; a
 * `{ok:false}` result is a registry that exists but cannot serve, which must
 * NOT fall through to a stale legacy cookie.
 */
export function activeAccountCredentials(force = false): DoubaoCredentials | undefined {
  const read = readRegistry(force)
  if (!read.ok) return failure(read.error)
  const registry = read.registry
  // No registry at all is the pre-multi-account install: let the legacy file
  // answer. A registry that EXISTS but holds no account is a deliberate
  // signed-out state — falling back there would resurrect a session the user
  // just removed.
  if (registry === undefined) return undefined
  if (registry.accounts.length === 0) {
    return failure('还没有豆包账号。请在豆包卡片里点「重新登录」扫码一次。')
  }
  const active = registry.accounts.find((account) => account.id === registry.activeAccountId)
    ?? registry.accounts[0]
  if (active === undefined) return failure('账号列表为空，请重新登录。')
  return credentialsFor(active, force)
}

export function loadAccountCredentials(id: string, force = false): DoubaoCredentials | undefined {
  const read = readRegistry(force)
  if (!read.ok) return failure(read.error)
  const account = read.registry?.accounts.find((entry) => entry.id === id)
  if (account === undefined) return undefined
  return credentialsFor(account, force)
}

/**
 * Active account first, then the pool in selection order.
 *
 * Only signed-in accounts are returned: a revoked row must never be a
 * failover target. When auto-switch is off this still returns the active
 * account, which lets the request path share one roster builder.
 */
export function accountCandidates(): AccountCandidate[] {
  const read = readRegistry()
  if (!read.ok || read.registry === undefined) return []
  const { registry } = read
  // Auto-switch off means the pool is a saved selection, not a failover list:
  // serving another account then would silently move the user without consent.
  const order = registry.autoSwitch
    ? [
        ...(registry.activeAccountId === null ? [] : [registry.activeAccountId]),
        ...registry.poolIds,
      ]
    : (registry.activeAccountId === null ? [] : [registry.activeAccountId])
  const seen = new Set<string>()
  const ordered: StoredAccount[] = []
  for (const id of order) {
    if (seen.has(id)) continue
    seen.add(id)
    const account = registry.accounts.find((entry) => entry.id === id)
    if (account !== undefined) ordered.push(account)
  }
  // One unseal for the roster this turn may use: this runs on the request path,
  // so a cold pool must not cost one blocking PowerShell spawn per member
  // before the first token can be written. Only the roster is opened — an
  // account the user did not put in the pool stays sealed in memory as before.
  warmCredentials(ordered)
  const candidates: AccountCandidate[] = []
  for (const account of ordered) {
    const credentials = credentialsFor(account)
    if (!credentials.ok) continue
    candidates.push({ id: account.id, label: account.label, credentials })
  }
  return candidates
}

function nextLabel(registry: Registry): string {
  return `豆包账号 ${registry.accounts.length + 1}`
}

/** A seal still to be applied, so a bulk import can pay for one helper process. */
interface PendingSeal {
  account: StoredAccount
  plaintext: Buffer
}

/**
 * Record a session on an account, sealing it now or deferring it.
 *
 * Deferring exists for bulk import: sealing inline would spawn one PowerShell
 * child per imported account, and the caller already knows it is about to seal
 * all of them. Assignment order is preserved, so two entries that land on the
 * same row still end up with the last one's session.
 */
function applySeal(
  account: StoredAccount,
  header: string,
  pairs: Array<[string, string]>,
  savedAt: number,
  pending: PendingSeal[] | undefined,
): void {
  const plaintext = Buffer.from(JSON.stringify({ header, pairs, savedAt }), 'utf8')
  if (pending !== undefined) {
    pending.push({ account, plaintext })
    return
  }
  account.sealed = sealAccountSecret(plaintext).toString('base64')
}

/** Seal every deferred session in one pass. Throws if any seal fails. */
function sealPending(pending: PendingSeal[]): void {
  if (pending.length === 0) return
  const sealed = sealAccountSecrets(pending.map((entry) => entry.plaintext))
  pending.forEach((entry, index) => {
    entry.account.sealed = sealed[index]?.toString('base64') ?? ''
  })
}

function mergeAccount(
  registry: Registry,
  input: {
    header: string
    pairs: Array<[string, string]>
    label?: string
    userId: string | null
    nickname: string | null
    source: AccountSource
  },
  pending?: PendingSeal[],
): { account: StoredAccount; created: boolean } {
  let existing = input.userId === null
    ? undefined
    : registry.accounts.find((account) => account.userId === input.userId)
  if (existing === undefined && input.userId === null) {
    // Identity was unavailable (offline sign-in). The header is the only
    // remaining stable key: matching it prevents every re-scan from becoming a
    // duplicate row just because the identity endpoint timed out.
    //
    // Read through the cache, not `unsealSession` directly: this comparison
    // walks every row, and a direct unseal would open each one with its own
    // blocking child process even when the session was already loaded.
    existing = registry.accounts.find((account) => {
      const credentials = credentialsFor(account)
      return credentials.ok && credentials.header === input.header
    })
  }
  if (existing === undefined && input.userId !== null) {
    // The migration row has no identity because it was adopted from the legacy
    // single-session file before any network call. The first real sign-in after
    // the upgrade should CLAIM that row, not sit beside it as a duplicate of the
    // same account.
    existing = registry.accounts.find((account) =>
      account.source === 'legacy' && account.userId === null)
  }
  const savedAt = Date.now()
  if (existing !== undefined) {
    applySeal(existing, input.header, input.pairs, savedAt, pending)
    existing.savedAt = savedAt
    existing.userId = input.userId
    if (input.nickname !== null) existing.nickname = input.nickname
    if (input.source === 'browser') existing.source = 'browser'
    return { account: existing, created: false }
  }
  const account: StoredAccount = {
    id: randomUUID(),
    label: input.label?.trim().slice(0, MAX_LABEL) || input.nickname || nextLabel(registry),
    userId: input.userId,
    nickname: input.nickname,
    createdAt: savedAt,
    source: input.source,
    sealed: '',
    savedAt,
  }
  applySeal(account, input.header, input.pairs, savedAt, pending)
  registry.accounts.push(account)
  return { account, created: true }
}

/**
 * Persist a fresh QR sign-in and make it active.
 *
 * Called by the auth route AFTER the legacy file has been written, so a failure
 * here cannot lose the session the scan just produced.
 */
export async function registerLoggedInAccount(
  pairs: Map<string, string>,
  options: { label?: string; makeActive?: boolean; joinPool?: boolean } = {},
): Promise<{ ok: boolean; id?: string; label?: string; created?: boolean; error?: string }> {
  const read = readRegistry()
  if (!read.ok) return { ok: false, error: read.error }
  const registry = read.registry ?? emptyRegistry()
  const credentials = credentialsFromPairs(pairs)
  const identity = await fetchAccountIdentity(credentials, {
    signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined,
  })
  const entryPairs = [...pairs.entries()]
  const merged = mergeAccount(registry, {
    header: credentials.header,
    pairs: entryPairs,
    ...(options.label === undefined ? {} : { label: options.label }),
    userId: identity.userId,
    nickname: identity.nickname,
    source: 'browser',
  })
  // Adding another pool account must not steal the user's current account. The
  // ordinary QR sign-in (no option) still makes the scanned account active, and
  // an empty registry has nobody else to keep.
  if (options.makeActive !== false || registry.activeAccountId === null) {
    registry.activeAccountId = merged.account.id
  }
  // joinPool forces membership for the dedicated 「扫码登录新账号」 flow;
  // ordinary login keeps the existing auto-switch / first-account rule.
  if (options.joinPool === true || registry.autoSwitch || registry.accounts.length === 1) {
    if (!registry.poolIds.includes(merged.account.id)) registry.poolIds.push(merged.account.id)
  }
  const written = writeRegistry(registry)
  if (!written.ok) return { ok: false, error: written.error }
  credentialCache.delete(merged.account.id)
  recordActivity({
    category: 'account',
    outcome: 'success',
    title: merged.created ? '新增账号' : '更新账号登录',
    detail: identity.nickname ?? merged.account.label,
    accountId: merged.account.id,
    accountLabel: merged.account.label,
  })
  return { ok: true, id: merged.account.id, label: merged.account.label, created: merged.created }
}

export function setActiveAccount(id: string, source: 'manual' | 'auto' = 'manual'): { ok: boolean; error?: string } {
  const read = readRegistry()
  if (!read.ok) return { ok: false, error: read.error }
  const registry = read.registry
  if (registry === undefined) return { ok: false, error: '还没有账号' }
  const account = registry.accounts.find((entry) => entry.id === id)
  if (account === undefined) return { ok: false, error: '账号不存在' }
  if (account.sealed === '') return { ok: false, error: '该账号需要重新登录后才能切换' }
  const previous = registry.accounts.find((entry) => entry.id === registry.activeAccountId)
  registry.activeAccountId = id
  const written = writeRegistry(registry)
  if (!written.ok) return written
  if (previous?.id !== id) {
    recordActivity({
      category: 'account',
      outcome: 'success',
      title: '切换账号',
      detail: `${previous?.label ?? '—'} → ${account.label}`,
      accountId: id,
      accountLabel: account.label,
      source,
    })
  }
  return { ok: true }
}

export function renameAccount(id: string, label: string): { ok: boolean; error?: string } {
  const trimmed = label.trim().slice(0, MAX_LABEL)
  if (trimmed === '') return { ok: false, error: '备注不能为空' }
  const read = readRegistry()
  if (!read.ok) return { ok: false, error: read.error }
  const account = read.registry?.accounts.find((entry) => entry.id === id)
  if (account === undefined) return { ok: false, error: '账号不存在' }
  account.label = trimmed
  const written = writeRegistry(read.registry as Registry)
  if (!written.ok) return written
  recordActivity({
    category: 'account',
    outcome: 'info',
    title: '重命名账号',
    detail: trimmed,
    accountId: id,
    accountLabel: trimmed,
  })
  return { ok: true }
}

export function removeAccount(id: string): { ok: boolean; error?: string } {
  const read = readRegistry()
  if (!read.ok) return { ok: false, error: read.error }
  const registry = read.registry
  if (registry === undefined) return { ok: false, error: '还没有账号' }
  const index = registry.accounts.findIndex((entry) => entry.id === id)
  if (index < 0) return { ok: false, error: '账号不存在' }
  const [removed] = registry.accounts.splice(index, 1)
  registry.poolIds = registry.poolIds.filter((entry) => entry !== id)
  if (registry.activeAccountId === id) {
    registry.activeAccountId = registry.accounts.find((entry) => entry.sealed !== '')?.id ?? registry.accounts[0]?.id ?? null
  }
  if (registry.poolIds.length === 0) registry.autoSwitch = false
  const written = writeRegistry(registry)
  if (!written.ok) return written
  credentialCache.delete(id)
  recordActivity({
    category: 'account',
    outcome: 'info',
    title: '移除账号',
    detail: removed?.label,
    accountId: id,
    accountLabel: removed?.label,
  })
  return { ok: true }
}

export function setAccountPool(input: { ids: string[]; autoSwitch: boolean }): { ok: boolean; error?: string } {
  const read = readRegistry()
  if (!read.ok) return { ok: false, error: read.error }
  const registry = read.registry
  if (registry === undefined) return { ok: false, error: '还没有账号' }
  const healthy = new Set(registry.accounts.filter((account) => account.sealed !== '').map((account) => account.id))
  const ids = [...new Set(input.ids.filter((id) => healthy.has(id)))]
  if (input.autoSwitch && ids.length === 0) {
    return { ok: false, error: '自动切换至少需要勾选一个已登录账号' }
  }
  registry.poolIds = ids
  registry.autoSwitch = input.autoSwitch && ids.length > 0
  const written = writeRegistry(registry)
  if (!written.ok) return written
  recordActivity({
    category: 'account',
    outcome: 'info',
    title: '更新账号池',
    detail: registry.autoSwitch ? `自动切换已开启（${ids.length} 个账号）` : '自动切换已关闭',
    source: 'manual',
  })
  return { ok: true }
}

/**
 * A server rejection is about ONE session, not the account list.
 *
 * Drop that account's sealed copy, keep its label so the user knows which row
 * needs a scan, and — when auto-switch is on — move to the next healthy pool
 * member instead of failing every turn until a manual fix.
 */
export function revokeAccountSession(id?: string): { revoked: string | null; switchedTo: string | null } {
  const read = readRegistry()
  if (!read.ok) return { revoked: null, switchedTo: null }
  const registry = read.registry
  const target = registry?.accounts.find((account) => account.id === (id ?? registry.activeAccountId))
  if (registry === undefined || target === undefined) return { revoked: null, switchedTo: null }
  target.sealed = ''
  target.savedAt = Date.now()
  let switchedTo: string | null = null
  if (registry.activeAccountId === target.id) {
    const next = registry.poolIds
      .map((entry) => registry.accounts.find((account) => account.id === entry))
      .find((account) => account !== undefined && account.id !== target.id && account.sealed !== '')
    if (registry.autoSwitch && next !== undefined) {
      registry.activeAccountId = next.id
      switchedTo = next.id
    }
  }
  writeRegistry(registry)
  credentialCache.delete(target.id)
  recordActivity({
    category: 'account',
    outcome: 'error',
    title: '登录态失效',
    detail: `${target.label} 已被服务器拒绝，需要重新登录`,
    accountId: target.id,
    accountLabel: target.label,
    suggestion: '在账号列表里重新登录该账号，或切换到其他账号。',
    source: 'auto',
  })
  return { revoked: target.id, switchedTo }
}

export function revokeActiveAccountSession(): { revoked: string | null; switchedTo: string | null } {
  return revokeAccountSession()
}

/**
 * Plain-JSON backup, dock compatible in spirit: portable because it carries the
 * cookies. The card warns before downloading; the file never reaches the server.
 */
export function exportAccounts(): { backup: AccountBackup; skipped: number } {
  const read = readRegistry(true)
  const backup: AccountBackup = {
    format: 'dsh-connect-doubao-plus.accounts',
    version: 1,
    exportedAt: Date.now(),
    accounts: [],
  }
  if (!read.ok || read.registry === undefined) return { backup, skipped: 0 }
  let skipped = 0
  // One unseal for the list, and nothing at all for accounts a recent turn
  // already opened — an export used to re-spawn a child per row regardless.
  warmCredentials(read.registry.accounts)
  for (const account of read.registry.accounts) {
    if (account.sealed === '') {
      skipped += 1
      continue
    }
    const credentials = credentialsFor(account)
    if (!credentials.ok) {
      skipped += 1
      continue
    }
    backup.accounts.push({
      label: account.label,
      header: credentials.header,
      pairs: [...credentials.pairs.entries()],
      savedAt: account.savedAt,
      userId: account.userId,
      nickname: account.nickname,
    })
  }
  return { backup, skipped }
}

function parseBackup(input: unknown): AccountBackup {
  if (typeof input !== 'object' || input === null) throw new Error('备份不是对象')
  const raw = input as Partial<AccountBackup>
  if (raw.format !== 'dsh-connect-doubao-plus.accounts') throw new Error('备份格式不匹配')
  if (raw.version !== 1) throw new Error('备份版本不支持')
  if (!Array.isArray(raw.accounts)) throw new Error('备份缺少 accounts')
  if (raw.accounts.length > MAX_ACCOUNTS) throw new Error(`一次最多导入 ${MAX_ACCOUNTS} 个账号`)
  const accounts: AccountBackupEntry[] = []
  for (const entry of raw.accounts) {
    if (typeof entry !== 'object' || entry === null) continue
    const row = entry as Partial<AccountBackupEntry>
    if (typeof row.header !== 'string' || !isPairArray(row.pairs)) continue
    accounts.push({
      label: typeof row.label === 'string' && row.label.trim() !== '' ? row.label.slice(0, MAX_LABEL) : '导入账号',
      header: row.header,
      pairs: row.pairs,
      savedAt: typeof row.savedAt === 'number' ? row.savedAt : Date.now(),
      userId: typeof row.userId === 'string' ? row.userId : null,
      nickname: typeof row.nickname === 'string' ? row.nickname : null,
    })
  }
  if (accounts.length === 0) throw new Error('备份里没有可导入的账号')
  const bytes = Buffer.byteLength(JSON.stringify(accounts), 'utf8')
  if (bytes > MAX_BACKUP_BYTES) throw new Error('备份超过 2 MB')
  return {
    format: 'dsh-connect-doubao-plus.accounts',
    version: 1,
    exportedAt: typeof raw.exportedAt === 'number' ? raw.exportedAt : Date.now(),
    accounts,
  }
}

/**
 * Import a backup, verifying every session with the read-only identity endpoint
 * before it is stored. An unchecked import would silently add dead rows that
 * only surface on the next chat turn.
 */
export async function importAccounts(input: unknown): Promise<ImportResult> {
  let backup: AccountBackup
  try {
    backup = parseBackup(input)
  } catch (error: unknown) {
    return { ok: false, added: 0, updated: 0, failed: [], error: (error as Error).message }
  }
  const read = readRegistry()
  if (!read.ok) return { ok: false, added: 0, updated: 0, failed: [], error: read.error }
  const registry = read.registry ?? emptyRegistry()
  let added = 0
  let updated = 0
  const failed: Array<{ label: string; reason: string }> = []
  // Every verified session is sealed together at the end: importing a backup of
  // ten accounts should cost one DPAPI helper, not ten blocking spawns.
  const pending: PendingSeal[] = []

  for (const entry of backup.accounts) {
    const pairs = new Map(entry.pairs)
    const missing = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name))
    if (missing.length > 0) {
      failed.push({ label: entry.label, reason: `缺少 ${missing.join(', ')}` })
      continue
    }
    const credentials = credentialsFromPairs(pairs)
    const identity = await fetchAccountIdentity(credentials, {
      signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined,
    })
    if (identity.userId === null) {
      failed.push({ label: entry.label, reason: '会话无法通过服务器验证（可能已过期）' })
      continue
    }
    const merged = mergeAccount(registry, {
      header: credentials.header,
      pairs: entry.pairs,
      label: entry.label,
      userId: identity.userId,
      nickname: identity.nickname ?? entry.nickname,
      source: 'import',
    }, pending)
    if (merged.created) added += 1
    else updated += 1
  }

  // Seal before choosing the active row: a deferred seal leaves `sealed` empty,
  // so picking "the first signed-in account" first would see every imported row
  // as signed out.
  try {
    sealPending(pending)
  } catch (error: unknown) {
    // Nothing has been written yet, so a failed seal leaves the registry exactly
    // as it was — better than persisting rows whose session is unreadable.
    return { ok: false, added: 0, updated: 0, failed, error: `登录态加密失败：${(error as Error).message}` }
  }

  if (registry.activeAccountId === null) {
    registry.activeAccountId = registry.accounts.find((account) => account.sealed !== '')?.id ?? null
  }
  const written = writeRegistry(registry)
  if (!written.ok) return { ok: false, added: 0, updated: 0, failed, error: written.error }
  recordActivity({
    category: 'account',
    outcome: failed.length === 0 ? 'success' : added + updated > 0 ? 'partial' : 'error',
    title: '导入账号备份',
    detail: `新增 ${added}，更新 ${updated}，失败 ${failed.length}`,
    suggestion: failed.length > 0 ? '失败的账号多为会话过期；在豆包网页重新登录后再导出。' : undefined,
  })
  return { ok: true, added, updated, failed }
}

/**
 * Adopt the pre-multi-account sealed session as account #1.
 *
 * No identity call: migration runs during plugin start-up and must not block on
 * the network. The label is generic until the next sign-in or rename.
 */
export function migrateLegacyAccount(): { migrated: boolean; error?: string } {
  if (existsSync(registryPath())) return { migrated: false }
  const legacy = loadBrowserCredentials()
  if (legacy === undefined) return { migrated: false }
  const registry = emptyRegistry()
  const pairs = [...legacy.pairs.entries()]
  const merged = mergeAccount(registry, {
    header: legacy.header,
    pairs,
    label: '豆包账号 1',
    userId: null,
    nickname: null,
    source: 'legacy',
  })
  registry.activeAccountId = merged.account.id
  registry.poolIds = [merged.account.id]
  const written = writeRegistry(registry)
  if (!written.ok) return { migrated: false, error: written.error }
  recordActivity({
    category: 'account',
    outcome: 'info',
    title: '迁移本机会话',
    detail: '原来的单账号登录已转为账号列表中的第一个账号',
    accountId: merged.account.id,
    accountLabel: merged.account.label,
  })
  return { migrated: true }
}

/** Install the active-account resolver used by every existing caller. */
export function installAccountProvider(): void {
  if (!installed) {
    migrateLegacyAccount()
    installed = true
  }
  setActiveCredentialProvider({
    read: (force) => activeAccountCredentials(force === true),
    invalidate: () => credentialCache.clear(),
  })
}

/** Test hook. */
export function resetAccountsCache(): void {
  registryCache = undefined
  credentialCache.clear()
  installed = false
}
