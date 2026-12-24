/**
 * Unit tests for the CLI account overview parser (doubao-cli-info.ts).
 * Pure parsing, no CLI invocation or network calls.
 */
import { describe, expect, it } from 'vitest'
import { parseCliModelList } from '../src/doubao-cli-info.ts'

describe('parseCliModelList', () => {
  it('extracts models from `doubao model list --json`, skipping [cli-chat] lines', () => {
    const raw = [
      '[cli-chat] {"level":"info","eventName":"cli_task_started"}',
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: {
          type: 'model_list',
          models: [
            { id: '9', name: 'Auto', is_default: false, efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
            { id: 'm1', name: 'DeepSeek V4.1 Flash', is_default: true, efforts: ['low', 'high', 'max'], default_effort: 'high' },
          ],
        },
      }),
    ].join('\n')
    const models = parseCliModelList(raw)
    expect(models).toHaveLength(2)
    expect(models[0]).toEqual({ id: '9', name: 'Auto', isDefault: false, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' })
    expect(models[1]?.isDefault).toBe(true)
  })

  it('returns an empty list when no model_list result line exists', () => {
    expect(parseCliModelList('[cli-chat] hello\n{"type":"result","result":{"type":"other"}}')).toEqual([])
  })
})
