/**
 * Keep the suite independent of the machine's real Doubao account.
 *
 * The risk-control circuit and the request throttle are PERSISTED/global state
 * with production defaults: on a machine that recently hit `710022004` every
 * test that streams a turn is blocked before its mocked fetch is reached, and
 * the 8s default interval times tests out. Tests must opt out explicitly
 * instead of inheriting whatever the account happens to be doing.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_DOUBAO_RISK_STATE_PATH = join(tmpdir(), `dsh-doubao-test-circuit-${process.pid}.json`)
process.env.DSH_DOUBAO_RISK_COOLDOWN_MS = '0'
process.env.DSH_DOUBAO_MIN_INTERVAL_MS = '0'
// A test must never drive (or spawn) a real browser.
process.env.DSH_DOUBAO_BROWSER_RELAY = '0'
/**
 * …and never drive the real desktop client either.
 *
 * The desktop bridge is a persisted switch in `~/.dsh`, so on a machine where
 * the user has it ON, every test that reaches a turn would try to launch the
 * Doubao desktop app and time out instead of exercising the code under test.
 * A suite must not depend on the state of the machine it runs on. The tests that
 * DO cover the bridge mock the module or set this variable themselves.
 */
process.env.DSH_DOUBAO_DESKTOP_BRIDGE = '0'
// The legacy suite exercises the original in-plugin direct egress against mocked fetch.
// Gateway-mode coverage lives in tests/doubao-gateway.test.ts (sets DSH_DOUBAO_UPSTREAM=gateway).
process.env.DSH_DOUBAO_GATEWAY = '0'
