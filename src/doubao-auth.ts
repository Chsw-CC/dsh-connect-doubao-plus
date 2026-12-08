/**
 * Doubao credentials — the sealed browser session and its platform sealing helpers.
 *
 * WHY THERE IS ONLY ONE SOURCE
 *
 * This module used to decrypt the desktop client's cookie jar: read the DPAPI
 * master key out of `<User Data>\Local State`, open
 * `<User Data>\Default\Network\Cookies` as SQLite, AES-GCM each `v10` value and
 * strip Chrome's host-binding prefix. It was removed, not merely deprecated,
 * because of a defect that no amount of care could fix from outside the app:
 *
 *   the client holds `Default\Network\Cookies` with an EXCLUSIVE lock while it
 *   runs, and this plugin exists precisely for an account whose app IS running.
 *   So the live read failed in the normal case, the code fell back to a 12-hour
 *   sealed copy, and once the server rotated the session every request was
 *   rejected upstream — with a local state that still looked "signed in", and
 *   therefore no local explanation for the user.
 *
 * The browser sign-in in `./doubao-auth-browser.ts` has neither of those
 * failure modes: it captures the cookies over CDP from a throwaway Chromium
 * profile, so there is no lock to lose, and what this module seals is exactly
 * what was just captured, so there is no stale copy to prefer. One source also
 * means one account: no fallback can silently serve whoever else happened to be
 * signed in somewhere on this machine.
 *
 * SECURITY: cookie values live in this process's memory and in one file that is
 * sealed before it touches disk — Windows DPAPI (current-user scope) on win32,
 * AES-256-GCM with a local 0600 key file elsewhere. Nothing here is logged, and
 * nothing leaves except the outbound request's `Cookie:` header.
 *
 * @module dsh-connect-doubao-plus/auth
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, rmSync, mkdtempSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { homeDir } from './doubao-profile.ts'
import { spawnSync } from 'node:child_process'
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'

export interface DoubaoCredentials {
  /** Cookie pairs ready for a `Cookie:` header. */
  header: string
  /** Individual pairs, for selective use (e.g. msToken in a query string). */
  pairs: Map<string, string>
  /** True when a usable session was loaded. */
  ok: boolean
  /** Human-readable reason when `ok` is false. Never contains a secret. */
  reason?: string
}

/**
 * How long a loaded session stays in the process cache.
 *
 * Not a security boundary: unsealing costs a child process on Windows (DPAPI), and
 * every upstream call wants the header, so the cache is what keeps a chat turn
 * from spawning one process per request. Doubao rotates its own cookies
 * server-side; the first rejected request is the accurate expiry signal.
 */
export const CREDENTIAL_TTL_MS = 10 * 60 * 1000

/**
 * Core cookie names Doubao actually requires to authenticate an account.
 *
 * `browserLogin()` still waits briefly for the full 9-cookie jar below so
 * anti-bot and expiry cookies (`sid_guard`, `ttwid`, `s_v_web_id`, ...) are
 * captured whenever issued, while `loadBrowserCredentials()` will not discard an
 * otherwise working session merely because an auxiliary tracking cookie was
 * blocked or delayed on a user's machine.
 */
export const CORE_AUTH_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
] as const

/**
 * Full cookie set Doubao's web/client stack normally sets.
 * Verified in M1/M2: this exact set authenticated while the app was closed.
 */
export const REQUIRED_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'sid_guard',
  'uid_tt',
  'ttwid',
  'odin_tt',
  'passport_csrf_token',
  's_v_web_id',
] as const

/* ------------------------------------------------------------------ *
 * Windows DPAPI
 * ------------------------------------------------------------------ */

interface DataBlob {
  cbData: number
  pbData: Buffer
}

/**
 * Absolute path to Windows PowerShell, or the bare name as a last resort.
 *
 * Resolving through PATH means a planted `powershell.exe` earlier in the search
 * order receives this call's input on stdin — which is a session cookie or the
 * DPAPI master key. The system copy lives at a fixed location, so ask for it.
 */
function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(direct) ? direct : 'powershell.exe'
}

/**
 * The environment handed to the DPAPI helper.
 *
 * An explicit allow-list rather than a spread of the host environment: that
 * environment carries every API key this DSH install has, and none of them has
 * any business in a process whose only job is one crypt32 call.
 */
function dpapiChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of [
    'SystemRoot',
    'windir',
    'SystemDrive',
    'ComSpec',
    'PATH',
    'PATHEXT',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    'OS',
    'PROCESSOR_ARCHITECTURE',
  ]) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  if (env.SystemRoot === undefined && env.windir !== undefined) env.SystemRoot = env.windir
  return env
}

const DPAPI_OK_PREFIX = 'DSH_DPAPI_OK:'
const BASE64_OUTPUT = /^[A-Za-z0-9+/]+={0,2}$/

class DpapiBlobRejectedError extends Error {
  constructor() {
    super('Windows DPAPI rejected the blob (CryptUnprotectData returned false)')
  }
}

function parseDpapiStdout(result: { status: number | null; stdout: string | null; stderr: string | null; error?: Error }): Buffer {
  if (result.error !== undefined) {
    throw new Error(`Windows DPAPI helper failed to start: ${result.error.message}`)
  }
  const stdout = result.stdout ?? ''
  if (stdout.trim() === '') {
    const stderr = result.stderr ?? ''
    throw new Error(
      `Windows DPAPI helper produced no output (status=${result.status}, ` +
      `stdout=${JSON.stringify(stdout.slice(0, 120))}, ` +
      `stderr=${JSON.stringify(stderr.slice(-400))})`,
    )
  }
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const candidate = line.trim()
    if (!candidate || candidate.startsWith('#') || candidate.startsWith('<')) continue
    if (candidate === 'DPAPI_CALL_FAILED') {
      throw new DpapiBlobRejectedError()
    }
    const payload = candidate.startsWith(DPAPI_OK_PREFIX)
      ? candidate.slice(DPAPI_OK_PREFIX.length)
      : candidate
    if (!BASE64_OUTPUT.test(payload) || payload.length % 4 !== 0) continue
    const decoded = Buffer.from(payload, 'base64')
    if (decoded.length > 0) return decoded
  }
  const stderr = result.stderr ?? ''
  throw new Error(
    `DPAPI helper returned no usable output (status=${result.status}, stderr=${JSON.stringify(stderr.slice(-300))})`,
  )
}

/**
 * Primary DPAPI path using the signed built-in .NET `System.Security` assembly
 * via `-EncodedCommand`: avoids `csc.exe` runtime compilation and temp `.ps1`
 * files, which antivirus / ConstrainedLanguage / AllSigned GPOs often block.
 */
function dpapiCallProtectedData(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  const op = mode === 'protect' ? 'Protect' : 'Unprotect'
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    'try {',
    `  $out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $null, $scope)`,
    '} catch [System.Security.Cryptography.CryptographicException] {',
    "  [Console]::Out.Write('DPAPI_CALL_FAILED')",
    '  exit 3',
    '}',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`,
  ].join('\r\n')
  const encoded = Buffer.from(ps, 'utf16le').toString('base64')
  const result = spawnSync(
    powershellPath(),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      maxBuffer: 1 << 24,
      windowsHide: true,
      input: blob.toString('base64'),
      env: dpapiChildEnv(),
    },
  )
  return parseDpapiStdout(result)
}

/**
 * Fallback DPAPI path calling `crypt32.dll` directly via P/Invoke in a temp script.
 * Used only if `System.Security.Cryptography.ProtectedData` could not be loaded.
 */
function dpapiCallNative(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  // The script is written to a temp .ps1 and run with `-File`, not passed via
  // -Command/-EncodedCommand: the C# P/Invoke source needs real newlines, and
  // any inline form flattens the here-string header into a parse error.
  const script = [
    // A param block must be the first statement in the file.
    'param([string]$Mode = "unprotect")',
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    // The C# source is built with -TypeDefinition rather than -MemberDefinition.
    //
    // Two constraints drive that choice, both learned the hard way:
    //  * -MemberDefinition demands -Name, which then moves the struct into a
    //    nested namespace where PowerShell cannot resolve `[DshCrypt.DshDataBlob]`;
    //  * declaring the out-param as `ref IntPtr` is WRONG. The native
    //    DATA_BLOB is { DWORD cbData; pbData } = 16 bytes, but `ref IntPtr`
    //    only writes 8, so the pointer half stays zero and the following
    //    Marshal.Copy reads freed memory and faults the process.
    //    The struct below is the only correct shape.
    // PowerShell single-quoted string, C# double quotes — one level only.
    '$cs = \'using System; using System.Runtime.InteropServices; [StructLayout(LayoutKind.Sequential)] public struct DshDataBlob { public int cbData; public IntPtr pbData; } public static class DshCrypt { [DllImport("crypt32.dll", SetLastError = true)] public static extern bool CryptUnprotectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); [DllImport("crypt32.dll", SetLastError = true)] public static extern bool CryptProtectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); }\'',
    'Add-Type -TypeDefinition $cs',
    // The payload arrives on STDIN, never in the environment: `env` of a child
    // process is visible to every other process of the same user (Task Manager,
    // WMI, a crashed-process dump), and this payload is a plaintext session —
    // the whole point of sealing it is that it does not travel in the clear.
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$len = [int]$bytes.Length',
    '$mem = [Runtime.InteropServices.Marshal]::AllocHGlobal($len)',
    '[Runtime.InteropServices.Marshal]::Copy($bytes, 0, $mem, $len)',
    '$inBlob = New-Object DshDataBlob',
    '$inBlob.cbData = $len',
    '$inBlob.pbData = $mem',
    '$outBlob = New-Object DshDataBlob',
    // CRYPTPROTECT_UI_FORBIDDEN = 0x1. Protect and unprotect share every
    // argument shape except the entry point, so the mode is one branch.
    "if ($Mode -eq 'protect') {",
    '  $ok = [DshCrypt]::CryptProtectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)',
    '} else {',
    '  $ok = [DshCrypt]::CryptUnprotectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)',
    '}',
    "if (-not $ok) { [Console]::Out.Write('DPAPI_CALL_FAILED'); exit 3 }",
    '$res = New-Object byte[] $outBlob.cbData',
    '[Runtime.InteropServices.Marshal]::Copy($outBlob.pbData, $res, 0, $outBlob.cbData)',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($res))`,
    '',
  ].join('\r\n')

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-doubao-dpapi-'))
  const scriptPath = join(scratch, 'unprotect.ps1')
  try {
    // UTF8 without a BOM: a BOM in a -File script makes PowerShell choke on the
    // very first line, which surfaces as a bare non-zero exit with no stderr.
    writeFileSync(scriptPath, script, 'utf8')
    // spawnSync rather than execFileSync: PowerShell writes a CLIXML preamble to
    // stderr even on success, and execFileSync discards stdout when that happens.
    const result = spawnSync(
      powershellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, mode],
      {
        encoding: 'utf8',
        maxBuffer: 1 << 24,
        windowsHide: true,
        // The payload rides on stdin (see the script above); the environment is
        // narrowed to what PowerShell needs to start.
        input: blob.toString('base64'),
        env: dpapiChildEnv(),
      },
    )
    return parseDpapiStdout(result)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Call CryptProtectData / CryptUnprotectData via a short-lived PowerShell child.
 *
 * Node has no built-in DPAPI binding and the plugin must not pull in a native
 * addon, so we shell out to the Windows Data Protection API. The payload travels
 * over stdin and stdout and never touches disk.
 */
function dpapiCall(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  try {
    return dpapiCallProtectedData(mode, blob)
  } catch (error: unknown) {
    if (error instanceof DpapiBlobRejectedError) throw error
    return dpapiCallNative(mode, blob)
  }
}

/* ------------------------------------------------------------------ *
 * Batched DPAPI
 * ------------------------------------------------------------------ */

/**
 * Why one child for many blobs.
 *
 * Almost none of a DPAPI call's cost is crypt32: it is PowerShell starting,
 * loading `System.Security` and JIT-compiling the call site. Measured on a cold
 * Windows runner that is ~20 s per spawn, and ~0.8 s on a warm desktop — paid
 * once per account on every path that reads a whole roster. A pool of five
 * accounts therefore stalled a chat turn's first token for five spawns, each
 * blocking the event loop because `spawnSync` gives it no chance to breathe.
 *
 * Batching does not weaken anything the single path does. The payload still
 * travels on stdin, the environment is still the same allow-list, and PowerShell
 * is still resolved by absolute path; one process simply handles N lines instead
 * of one. Anything unexpected about the batch answer — a helper that would not
 * start, a script error, a reply count that does not match the request — falls
 * back to the per-blob path, so the worst case is exactly the old behaviour.
 */
const DPAPI_ITEM_OK_PREFIX = 'DSH_DPAPI_ITEM_OK:'
const DPAPI_ITEM_FAIL = 'DSH_DPAPI_ITEM_FAIL'

function dpapiBatchProtectedData(mode: 'protect' | 'unprotect', blobs: readonly Buffer[]): Array<Buffer | undefined> {
  const op = mode === 'protect' ? 'Protect' : 'Unprotect'
  // One blob per line in, one verdict per line out. Base64 contains no newline,
  // so line framing needs no escaping and no JSON depth to reason about.
  //
  // A per-item `try` is the whole point: one revoked or corrupt session must not
  // cost the other accounts their answer, which is what a single batched call
  // sharing one exception would do.
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    '$lines = [Console]::In.ReadToEnd() -split "`r?`n"',
    'foreach ($line in $lines) {',
    '  $item = $line.Trim()',
    "  if ($item -eq '') { continue }",
    '  try {',
    '    $bytes = [System.Convert]::FromBase64String($item)',
    `    $out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $null, $scope)`,
    `    [Console]::Out.WriteLine('${DPAPI_ITEM_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`,
    '  } catch {',
    `    [Console]::Out.WriteLine('${DPAPI_ITEM_FAIL}')`,
    '  }',
    '}',
  ].join('\r\n')
  const encoded = Buffer.from(ps, 'utf16le').toString('base64')
  const result = spawnSync(
    powershellPath(),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      maxBuffer: 1 << 24,
      windowsHide: true,
      input: blobs.map((blob) => blob.toString('base64')).join('\n'),
      env: dpapiChildEnv(),
    },
  )
  return parseDpapiBatchStdout(result, blobs.length)
}

function parseDpapiBatchStdout(
  result: { status: number | null; stdout: string | null; stderr: string | null; error?: Error },
  expected: number,
): Array<Buffer | undefined> {
  if (result.error !== undefined) {
    throw new Error(`Windows DPAPI batch helper failed to start: ${result.error.message}`)
  }
  const stdout = result.stdout ?? ''
  const results: Array<Buffer | undefined> = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === DPAPI_ITEM_FAIL) {
      results.push(undefined)
      continue
    }
    if (!line.startsWith(DPAPI_ITEM_OK_PREFIX)) continue
    const payload = line.slice(DPAPI_ITEM_OK_PREFIX.length)
    if (!BASE64_OUTPUT.test(payload) || payload.length % 4 !== 0) {
      results.push(undefined)
      continue
    }
    const decoded = Buffer.from(payload, 'base64')
    results.push(decoded.length > 0 ? decoded : undefined)
  }
  // A short answer is not a partial success: an item the script never reached
  // would silently read as "no session", which is indistinguishable from a
  // revoked one. Fall back instead, so each blob gets the single path's verdict.
  if (results.length !== expected) {
    const stderr = result.stderr ?? ''
    throw new Error(
      `DPAPI batch helper answered ${results.length}/${expected} items ` +
      `(status=${result.status}, stderr=${JSON.stringify(stderr.slice(-300))})`,
    )
  }
  return results
}

/**
 * One child for many blobs, falling back to one child per blob.
 *
 * `undefined` means "this blob did not open" — the same outcome the callers
 * already produce when `unsealSession` throws, so a rejected or foreign blob
 * keeps being indistinguishable from an absent session at the registry layer.
 */
function dpapiCallBatch(mode: 'protect' | 'unprotect', blobs: readonly Buffer[]): Array<Buffer | undefined> {
  if (blobs.length === 0) return []
  // One blob cannot benefit from the batch framing, and the single path is the
  // one that has the native P/Invoke fallback behind it.
  if (blobs.length === 1) {
    const [only] = blobs
    try {
      return only === undefined ? [undefined] : [dpapiCall(mode, only)]
    } catch {
      return [undefined]
    }
  }
  try {
    return dpapiBatchProtectedData(mode, blobs)
  } catch (error: unknown) {
    if (process.env.DSH_DOUBAO_DEBUG_PLAN === '1') {
      process.stderr.write(`[dpapi] batch ${mode} failed, falling back per blob: ${(error as Error).message}\n`)
    }
    return blobs.map((blob) => {
      try {
        return dpapiCall(mode, blob)
      } catch {
        return undefined
      }
    })
  }
}

/* ------------------------------------------------------------------ *
 * Platform sealing
 * ------------------------------------------------------------------ */

/**
 * Sealing backend for non-Windows platforms.
 *
 * Windows uses DPAPI (current-user scope, implemented above). Node has no
 * DPAPI binding on macOS / Linux, so those platforms use AES-256-GCM with a
 * 32-byte key kept in a 0600 file under ~/.dsh. That is the same trust
 * boundary: another local account (or another machine) cannot open the
 * session, and the key never leaves this user's home directory.
 *
 * The sealed blob carries a short version magic so a stale DPAPI blob — or a
 * future format change — is rejected as an unknown-format blob instead of
 * being misread. loadBrowserCredentials() already turns any decrypt failure
 * into not-signed-in, which is exactly the right recovery (a fresh QR scan).
 */
const SEAL_KEY_FILENAME = 'doubao-credentials.key'
const SEAL_MAGIC = Buffer.from('DSHD1:', 'latin1')
const SEAL_IV_BYTES = 12
const SEAL_TAG_BYTES = 16

function sealKeyPath(): string {
  return join(homeDir(), '.dsh', SEAL_KEY_FILENAME)
}

/** Read the local key, creating it (0600) on first use. */
function sealKey(): Buffer {
  try {
    const existing = readFileSync(sealKeyPath())
    if (existing.length === 32) return existing
  } catch {
    // Missing, unreadable, or wrong size: create a fresh key below.
  }
  const key = randomBytes(32)
  mkdirSync(dirname(sealKeyPath()), { recursive: true })
  writeFileSync(sealKeyPath(), key, { mode: 0o600 })
  return key
}

/** Seal a plaintext blob for this machine (DPAPI on win32, AES-GCM elsewhere). */
function sealBlob(plaintext: Buffer): Buffer {
  if (process.platform === 'win32') return dpapiCall('protect', plaintext)
  return aesSeal(sealKey(), plaintext)
}

/** Reverse sealBlob; throws on an unknown format or a failed auth tag. */
function unsealBlob(sealed: Buffer): Buffer {
  if (process.platform === 'win32') return dpapiCall('unprotect', sealed)
  return aesUnseal(sealKey(), sealed)
}

/** AES-256-GCM seal with an already-loaded key (see {@link sealKey}). */
function aesSeal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(SEAL_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([SEAL_MAGIC, iv, cipher.getAuthTag(), body])
}

/** Reverse {@link aesSeal}; throws on an unknown format or a failed auth tag. */
function aesUnseal(key: Buffer, sealed: Buffer): Buffer {
  const header = SEAL_MAGIC.length + SEAL_IV_BYTES + SEAL_TAG_BYTES
  if (sealed.length < header || !sealed.subarray(0, SEAL_MAGIC.length).equals(SEAL_MAGIC)) {
    throw new Error('unknown sealed-session format')
  }
  let off = SEAL_MAGIC.length
  const iv = sealed.subarray(off, off + SEAL_IV_BYTES); off += SEAL_IV_BYTES
  const tag = sealed.subarray(off, off + SEAL_TAG_BYTES); off += SEAL_TAG_BYTES
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(sealed.subarray(off)), decipher.final()])
}

/**
 * Seal a secret for the account registry.
 *
 * The registry stores many sessions in one file, so it cannot reuse the
 * single-session file helpers above. The primitive is the same one: DPAPI on
 * Windows, AES-256-GCM under `~/.dsh/doubao-credentials.key` elsewhere. Kept
 * as a narrow export instead of a public "encrypt anything" surface.
 */
export function sealAccountSecret(plaintext: Buffer): Buffer {
  return sealBlob(plaintext)
}

/** Reverse {@link sealAccountSecret}; throws on tampering or a foreign key. */
export function unsealAccountSecret(sealed: Buffer): Buffer {
  return unsealBlob(sealed)
}

/**
 * Seal many secrets in ONE helper process instead of one process each.
 *
 * Same primitive and same failure behaviour as {@link sealAccountSecret} — a
 * seal that cannot be performed still throws — but an account pool that imports
 * five sessions pays one PowerShell start-up instead of five.
 */
export function sealAccountSecrets(plaintexts: readonly Buffer[]): Buffer[] {
  if (plaintexts.length === 0) return []
  if (process.platform === 'win32') {
    const sealed = dpapiCallBatch('protect', plaintexts)
    return sealed.map((blob, index) => {
      if (blob === undefined) {
        throw new Error(`Windows DPAPI could not seal account secret #${index + 1}`)
      }
      return blob
    })
  }
  const key = sealKey()
  return plaintexts.map((plaintext) => aesSeal(key, plaintext))
}

/**
 * Unseal many secrets in ONE helper process.
 *
 * `undefined` marks a blob that did not open — rejected, tampered with, or
 * sealed by another user or machine. It is deliberately not an exception: the
 * registry keeps every other account's answer, and an account whose session
 * cannot be read is already reported as "needs a fresh sign-in", which is the
 * same thing the caller would do with a caught throw.
 */
export function unsealAccountSecrets(sealed: readonly Buffer[]): Array<Buffer | undefined> {
  if (sealed.length === 0) return []
  if (process.platform === 'win32') return dpapiCallBatch('unprotect', sealed)
  const key = sealKey()
  return sealed.map((blob) => {
    try {
      return aesUnseal(key, blob)
    } catch {
      return undefined
    }
  })
}

/* ------------------------------------------------------------------ *
 * The sealed browser session
 * ------------------------------------------------------------------ */

/**
 * Where the one usable session lives.
 *
 * The file name keeps the `-browser` suffix it was introduced with so an
 * existing sealed session survives the upgrade that removed the client path.
 *
 * There is no TTL here, on purpose: the session lives ~30 days server-side and
 * the FIRST rejected request is the accurate expiry signal. A clock on top of
 * that could only invent failures for a session that still works.
 */
const BROWSER_CACHE_FILENAME = 'doubao-credentials-browser.dpapi'

function browserCachePath(): string {
  return join(homeDir(), '.dsh', BROWSER_CACHE_FILENAME)
}

/** Seal browser-harvested cookies to disk. Throws if sealing fails. */
/**
 * Persist a browser session, optionally without touching the quarantine.
 *
 * `keepQuarantine` exists for COOKIE ROTATION. A rotated `x-ms-token` is not a
 * new sign-in, so it must not delete the parked session that 「恢复上次登录」
 * depends on — clearing it there would quietly turn a background refresh into
 * the loss of the user's only recoverable copy.
 */
export function saveBrowserCredentials(pairs: Map<string, string>, options: { keepQuarantine?: boolean } = {}): void {
  const header = [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  const payload = JSON.stringify({
    savedAt: Date.now(),
    source: 'browser',
    header,
    pairs: [...pairs.entries()],
  })
  const sealed = sealBlob(Buffer.from(payload, 'utf8'))
  mkdirSync(dirname(browserCachePath()), { recursive: true })
  writeFileSync(browserCachePath(), sealed, { mode: 0o600 })
  // A fresh sign-in supersedes whatever was parked: keeping it would leave a
  // restorable SECOND account on disk, and 「恢复上次登录」 would silently switch
  // the user away from the account they just scanned in.
  if (options.keepQuarantine !== true) clearQuarantinedBrowserCredentials()
}

/** Read the sealed browser session along with a failure diagnosis when unusable. */
function readBrowserCredentials():
  | { ok: true; credentials: DoubaoCredentials }
  | { ok: false; kind: 'missing' | 'dpapi' | 'incomplete'; reason: string } {
  let sealed: Buffer
  try {
    sealed = readFileSync(browserCachePath())
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      return {
        ok: false,
        kind: 'missing',
        reason: '还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。',
      }
    }
    return {
      ok: false,
      kind: 'dpapi',
      reason: `本机保存的会话无法读取（${(error as Error)?.message ?? String(error)}），请重新登录一次。`,
    }
  }

  let parsed: { header?: unknown; pairs?: unknown }
  try {
    const json = unsealBlob(sealed).toString('utf8')
    parsed = JSON.parse(json) as { header?: unknown; pairs?: unknown }
  } catch (error: unknown) {
    return {
      ok: false,
      kind: 'dpapi',
      reason: `本机保存的会话无法解密（${(error as Error)?.message ?? String(error)}），请重新登录一次。`,
    }
  }

  if (typeof parsed.header !== 'string' || !Array.isArray(parsed.pairs)) {
    return {
      ok: false,
      kind: 'dpapi',
      reason: '本机保存的会话格式损坏（无法解密），请重新登录一次。',
    }
  }
  const pairs = new Map<string, string>()
  for (const entry of parsed.pairs) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [name, value] = entry as [unknown, unknown]
    if (typeof name === 'string' && typeof value === 'string' && name !== '') pairs.set(name, value)
  }
  const missingCore = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name))
  // A file that decrypts but lacks a core auth cookie is a HALF session: the
  // scan was abandoned mid-flow or the server rotated part of the jar. Serving
  // it would fail upstream with a message about the account, not about the
  // login, so treat it as absent and let the card ask for a fresh scan.
  if (missingCore.length > 0) {
    return {
      ok: false,
      kind: 'incomplete',
      reason: `登录态不完整（缺少 ${missingCore.join(', ')}），请在豆包卡片里点「重新登录」重新扫码。`,
    }
  }
  return { ok: true, credentials: { ok: true, header: parsed.header, pairs } }
}

/** Read the sealed browser session, or `undefined` when absent/unusable. */
export function loadBrowserCredentials(): DoubaoCredentials | undefined {
  const result = readBrowserCredentials()
  return result.ok ? result.credentials : undefined
}

/** True when a sealed browser session exists on disk. */
export function hasBrowserCredentials(): boolean {
  return loadBrowserCredentials() !== undefined
}

/**
 * Where a revoked sealed session is parked instead of being destroyed.
 *
 * One file, not a history: a second revocation before a successful sign-in
 * overwrites the first, and the surviving copy is still the most recent login.
 */
function browserCacheQuarantinePath(): string {
  return `${browserCachePath()}.dead`
}

/**
 * Drop the sealed session (a re-login always overwrites it).
 *
 * QUARANTINE, not deletion. The caller reaches this by reading the server's
 * 401/403 as "this login is dead", which is the right reading only MOST of the
 * time: an intermediate proxy, a risk-control false positive, a second account
 * overwriting the jar, or any 401 that says nothing about the cookie jar all
 * leave a session that still works. Destroying the only local copy of it made
 * every one of those a full QR re-scan, and the user's fix (「重新登录」) the only
 * way back.
 *
 * So the file is renamed aside. Every normal read still sees "not signed in"
 * -- the behaviour the delete was protecting -- while recovery stays a rename
 * away. `saveBrowserCredentials` deletes it once a fresh sign-in has actually
 * succeeded, so the quarantined copy never outlives a real login as a stale
 * second account.
 */
export function clearBrowserCredentials(): void {
  const live = browserCachePath()
  const parked = browserCacheQuarantinePath()
  if (!existsSync(live)) {
    // Nothing live to park. Do NOT touch `parked` here: an earlier revocation
    // may have left a recoverable session the user has not acted on yet, and
    // clearing it on a no-op call would silently discard the one thing
    // 「恢复上次登录」 depends on.
    return
  }
  try {
    // rename overwrites on both Windows and POSIX, which is what we want: the
    // newest revoked session replaces the older parked one.
    renameSync(live, parked)
    return
  } catch {
    // Windows refuses a rename while another handle holds the file open (an
    // antivirus scan, a lingering reader). Losing the session there meant a
    // full re-scan, so fall back to copy-then-delete: it survives the case
    // rename cannot, and only gives up if the READ itself fails.
  }
  try {
    const bytes = readFileSync(live)
    writeFileSync(parked, bytes, { mode: 0o600 })
    unlinkSync(live)
  } catch {
    // Last resort: leaving a stale live file would keep serving a dead
    // session, so it still goes -- but this is now the only branch that can
    // lose the bytes, and it covers an unreadable file rather than a merely
    // occupied one.
    try { unlinkSync(live) } catch { /* already gone */ }
  }
}

/**
 * Put a quarantined session back, for recovery when the 401 was not the account's.
 *
 * `loadDoubaoCredentials` never calls this: serving an unverified parked session
 * automatically would recreate the staleness problem that deleting it was
 * meant to fix (see the module header). It exists for the explicit user action
 * -- 「恢复上次登录」 -- where the human is the verification.
 *
 * Returns false when nothing is parked, so the caller can say so honestly.
 */
export function restoreBrowserCredentials(): boolean {
  const parked = browserCacheQuarantinePath()
  if (!existsSync(parked)) return false
  try {
    renameSync(parked, browserCachePath())
    return true
  } catch {
    return false
  }
}

/** True when a revoked session is still parked and could be restored. */
export function hasQuarantinedBrowserCredentials(): boolean {
  return existsSync(browserCacheQuarantinePath())
}

/**
 * Delete a parked revoked session.
 *
 * Called once a fresh sign-in succeeds, so the parked file cannot outlive it as
 * a restorable SECOND account: 「恢复上次登录」 would otherwise put the user back
 * on the account they just signed out of.
 */
export function clearQuarantinedBrowserCredentials(): void {
  try { unlinkSync(browserCacheQuarantinePath()) } catch { /* nothing parked */ }
}

/* ------------------------------------------------------------------ *
 * Profile location
 * ------------------------------------------------------------------ */

/**
 * Locate the Doubao Chromium profile directory on this machine.
 *
 * Discovery lives in `./doubao-profile.ts` and is re-exported here because
 * every caller (discovery, upstream, doctor, probe) reaches for it through this
 * module. It is no longer hardcoded to `%LOCALAPPDATA%`: the app lets users put
 * `User Data` on another drive, and a fixed path made those installs look "not
 * installed". The cookie jar inside that folder is no longer read — the paths
 * still matter for the task-mode workspace and for diagnostics.
 */
export {
  findDoubaoUserDataDir,
  listDoubaoProfiles,
  describeProfileLocation,
  extractUserDataDir,
  resolveUserProvided,
  setProfileOverride,
  looksLikeProfile,
  PROFILE_ENV,
  type DoubaoProfileLocation,
  type ProfileSource,
} from './doubao-profile.ts'

/* ------------------------------------------------------------------ *
 * Public entry point
 * ------------------------------------------------------------------ */

const DPAPI_FAILURE_CACHE_TTL_MS = 15_000
let cached: { at: number; credentials: DoubaoCredentials; ttlMs: number } | undefined

/**
 * Optional multi-account resolver, installed by `doubao-accounts.ts`.
 *
 * The single-session helpers below stay the fallback so CLI entry points
 * (`doctor`, `probe`) and a fresh install — where no registry exists yet —
 * keep working unchanged. Once a registry exists its active account wins,
 * which makes every existing caller (`chat`, quota, check-in, status) follow
 * the account the user selected without teaching each one about accounts.
 */
let activeCredentialProvider: {
  read: (force?: boolean) => DoubaoCredentials | undefined
  invalidate: () => void
} | undefined

export function setActiveCredentialProvider(provider: {
  read: (force?: boolean) => DoubaoCredentials | undefined
  invalidate: () => void
} | undefined): void {
  activeCredentialProvider = provider
  cached = undefined
}

/**
 * The session this plugin runs on: the sealed browser sign-in, or a failure that
 * tells the user what to do about it.
 *
 * Cached in process memory for `CREDENTIAL_TTL_MS` because the read costs a
 * PowerShell child process. A failure is reported as `{ ok: false, reason }`
 * rather than thrown so the provider can surface an actionable message instead
 * of a stack trace; the login route drops this cache, so a fresh scan is visible
 * immediately. Missing-file (`ENOENT`) reads are cheap and never cached, so a
 * CLI sign-in is picked up immediately without a restart.
 */
export function loadDoubaoCredentials(options: { force?: boolean } = {}): DoubaoCredentials {
  const provided = activeCredentialProvider?.read(options.force === true)
  if (provided !== undefined) return provided

  const now = Date.now()
  if (!options.force && cached !== undefined && now - cached.at < cached.ttlMs) {
    return cached.credentials
  }

  const read = readBrowserCredentials()
  const credentials: DoubaoCredentials = read.ok
    ? read.credentials
    : {
        ok: false,
        reason: read.reason,
        header: '',
        pairs: new Map(),
      }

  if (read.ok) {
    cached = { at: now, credentials, ttlMs: CREDENTIAL_TTL_MS }
  } else if (read.kind === 'dpapi') {
    cached = { at: now, credentials, ttlMs: DPAPI_FAILURE_CACHE_TTL_MS }
  } else {
    cached = undefined
  }
  return credentials
}

/** Drop the in-memory cache. Used by tests and by explicit user refresh. */
export function invalidateCredentialCache(): void {
  cached = undefined
  activeCredentialProvider?.invalidate()
}

/**
 * Revoke the sealed session on disk as well.
 *
 * Called when the server refuses the session. Replacing it needs a fresh QR
 * scan, so keeping the file would only make every later request fail the same
 * way while the card still showed a signed-in account — the user's fix
 * (「重新登录」) would then look like it had no effect. Deleting it makes the
 * next request say "log in", which is the truth.
 */
export function clearCredentialCache(): void {
  cached = undefined
  activeCredentialProvider?.invalidate()
  clearBrowserCredentials()
}
