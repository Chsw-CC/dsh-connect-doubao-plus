/**
 * Name resolution for a live (third-party) model key.
 *
 * Measured on a signed-in account, 2026-11-29: the menu offered 19 models and
 * `person-deepseek-v4-1-flash-261017` was one of them. The probe used the
 * catalog-only resolver, so the request went out with `model_name` equal to the
 * raw key and the completion event reported the id as the model's name. Passing
 * the live catalog in fixes that without touching routing.
 */
import { describe, expect, it } from 'vitest'

import { findDoubaoModel, type DoubaoModelInfo } from '../src/doubao-catalog.ts'

const DEEPSEEK: DoubaoModelInfo = {
  id: 'person-deepseek-v4-1-flash-261017',
  name: 'DeepSeek V4.1 Flash',
  reasoning: true,
}

describe('findDoubaoModel with a live catalog', () => {
  it('uses the name the menu published for a discovered key', () => {
    expect(findDoubaoModel(DEEPSEEK.id, [DEEPSEEK])).toMatchObject({
      id: DEEPSEEK.id,
      name: 'DeepSeek V4.1 Flash',
    })
  })

  it('keeps the raw key as the name when no live catalog is supplied', () => {
    expect(findDoubaoModel(DEEPSEEK.id).name).toBe(DEEPSEEK.id)
  })

  it('lets the static catalog win for a key it already knows by name', () => {
    expect(findDoubaoModel('5', [{ id: '5', name: 'wrong name', reasoning: true }]).name).toBe('豆包 2.1 Pro')
  })
})
