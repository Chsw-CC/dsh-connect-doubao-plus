import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stageAcpImages } from '../src/doubao-acp-chat.ts'

describe('stageAcpImages', () => {
  it('returns no hint or cleanup action when there are no images', () => {
    const r = stageAcpImages([], process.cwd())
    expect(r.hint).toBe('')
    r.cleanup()
  })

  it('writes inbound images into the CLI workspace and cleans them up', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'acp-stage-'))
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47])
    const r = stageAcpImages([{ bytes, format: 'png' }], cwd)
    expect(r.hint).toContain('.dsh-doubao-inbound')
    expect(r.hint).toContain('.png')
    const match = r.hint.match(/([^\s]*\.dsh-doubao-inbound[^\s]*\.png)/)
    expect(match).not.toBeNull()
    const file = match?.[1] as string
    expect(existsSync(file)).toBe(true)
    expect(Array.from(readFileSync(file))).toEqual([0x89, 0x50, 0x4e, 0x47])
    r.cleanup()
    expect(existsSync(file)).toBe(false)
    rmSync(cwd, { recursive: true, force: true })
  })
})
