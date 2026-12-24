/**
 * Unit tests for the gateway-to-CLI session handoff state (doubao-cli-handoff.ts).
 * Uses a temporary USERPROFILE so the real user's handoff map is untouched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  forgetGatewayConversation,
  gatewayConversationFor,
  handoffStateFile,
  isServerConversationId,
  readHandoffMap,
  rememberGatewayConversation,
} from '../src/doubao-cli-handoff.ts'

const saved = { ...process.env }
let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-handoff-'))
  process.env.USERPROFILE = home
})

afterEach(() => {
  process.env = { ...saved }
  rmSync(home, { recursive: true, force: true })
})

describe('isServerConversationId', () => {
  it('accepts numeric Doubao IM conversation ids', () => {
    expect(isServerConversationId('38461998926420482')).toBe(true)
  })
  it('rejects UUIDs, short numbers, and empty values', () => {
    expect(isServerConversationId('e84ae543-8deb-4d5c-8609-2514a2709d81')).toBe(false)
    expect(isServerConversationId('12345')).toBe(false)
    expect(isServerConversationId(undefined)).toBe(false)
  })
})

describe('handoff map persistence', () => {
  it('returns an empty map when no state file exists', () => {
    expect(readHandoffMap()).toEqual({})
    expect(gatewayConversationFor('ds-1')).toBeUndefined()
  })

  it('remembers and forgets a server conversation id for a DSH conversation', () => {
    rememberGatewayConversation('ds-1', '38461998926420482')
    expect(handoffStateFile()).toContain('doubao-gateway-conversation.json')
    expect(gatewayConversationFor('ds-1')).toBe('38461998926420482')
    expect(gatewayConversationFor('ds-other')).toBeUndefined()
    forgetGatewayConversation('ds-1')
    expect(gatewayConversationFor('ds-1')).toBeUndefined()
  })

  it('ignores invalid ids and corrupt state files', () => {
    rememberGatewayConversation('ds-1', 'not-a-number')
    expect(readHandoffMap()).toEqual({})
    mkdirSync(dirname(handoffStateFile()), { recursive: true })
    writeFileSync(handoffStateFile(), 'broken json', 'utf8')
    expect(readHandoffMap()).toEqual({})
  })
})
