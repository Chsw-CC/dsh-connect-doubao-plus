/**
 * Transport selection for dsh-connect-doubao-plus.
 *
 * Three egress paths, resolved once per process (and re-read when the config
 * cache is invalidated):
 *
 *   acp      Native ACP over the local Doubao CLI (`doubao acp serve`).
 *            Zero web cookies / device fingerprint per turn — the lowest
 *            `710022004` risk-control exposure. Requires `@bytedance/doubao-cli`
 *            and `doubao login`. Chat turns only; images/quota/checkin/accounts
 *            still ride the HTTP paths the CLI does not implement.
 *   gateway  The companion Python `doubao-gw` HTTP gateway (see `gateway/`).
 *            Full feature surface (images, quota, checkin, account pool) over
 *            the Doubao private wire with TLS impersonation.
 *   direct   The original in-plugin reverse proxy (raw Doubao HTTP + desktop
 *            bridge / browser relay). The v1.7-and-earlier egress.
 *
 * Resolution order (first match wins):
 *   1. `DSH_DOUBAO_UPSTREAM`  — acp|cli | gateway|gw|on|1 | direct|native|off|0
 *   2. `DSH_DOUBAO_TRANSPORT` — acp | gateway | direct (explicit knob)
 *   3. `DSH_DOUBAO_GATEWAY`   — 0|false|off|no forces `direct`
 *   4. Default — `acp` when the CLI is installed, else `gateway` when a
 *      gateway URL/key is configured, else `direct`.
 *
 * `managedEgress()` is the predicate the shim/upstream use for the stateless
 * short-circuits (single synthetic account, no direct-path conversation resume,
 * no direct-path project binding): it is true for BOTH `acp` and `gateway`.
 * Project binding is still available on the managed paths: `acpStreamChat`
 * bootstraps a project-bound conversation through `gatewayStreamChat`, and the
 * companion gateway resolves/creates `dsh-connect-doubao-plus` by name.
 *
 * @module dsh-connect-doubao-plus/transport
 */
import { findCli } from './doubao-acp.ts'

export type TransportMode = 'acp' | 'gateway' | 'direct'

let cached: { at: number; mode: TransportMode } | undefined
const CACHE_MS = 3_000

function normalise(raw: string): TransportMode | undefined {
  const v = raw.trim().toLowerCase()
  if (v === 'acp' || v === 'cli' || v === 'doubao-cli') return 'acp'
  if (v === 'gateway' || v === 'gw' || v === 'on' || v === '1') return 'gateway'
  if (v === 'direct' || v === 'native' || v === 'off' || v === '0') return 'direct'
  return undefined
}

/** Resolve the active transport mode (memoised for 3 s). */
export function transportMode(): TransportMode {
  const now = Date.now()
  if (cached !== undefined && now - cached.at < CACHE_MS) return cached.mode
  const mode = resolveMode()
  cached = { at: now, mode }
  return mode
}

function resolveMode(): TransportMode {
  const upstream = (process.env.DSH_DOUBAO_UPSTREAM ?? '').trim()
  if (upstream !== '') {
    const m = normalise(upstream)
    if (m !== undefined) return m
  }
  const explicit = (process.env.DSH_DOUBAO_TRANSPORT ?? '').trim()
  if (explicit !== '') {
    const m = normalise(explicit)
    if (m !== undefined) return m
  }
  const gw = (process.env.DSH_DOUBAO_GATEWAY ?? '').trim().toLowerCase()
  if (gw === '0' || gw === 'false' || gw === 'off' || gw === 'no') return 'direct'
  // ACP-only by default: chat always rides the local Doubao CLI (the zero-cookie
  // path). When the CLI is missing, acpStreamChat surfaces a clear "install the
  // CLI" error — the settings card's Install-CLI button resolves it — instead of
  // silently falling back to the cookie-bearing gateway/direct egress. The
  // gateway/direct modes remain reachable ONLY through the explicit env escape
  // hatches above (tests + emergency rollback), never as a default.
  return 'acp'
}

/** True when the egress is managed (acp or gateway) rather than the direct path. */
export function managedEgress(): boolean {
  return transportMode() !== 'direct'
}

/** True when chat turns should ride the native ACP CLI transport. */
export function acpChatEnabled(): boolean {
  return transportMode() === 'acp'
}

/** True when chat turns should ride the HTTP gateway. */
export function gatewayHttpEnabled(): boolean {
  return transportMode() === 'gateway'
}

/** Whether the Doubao CLI is installed (ACP precondition). */
export function acpReady(explicitExe?: string): boolean {
  return findCli(explicitExe) !== undefined
}

/** Test hook: drop the memoised mode. */
export function __resetTransportCacheForTests(): void {
  cached = undefined
}
