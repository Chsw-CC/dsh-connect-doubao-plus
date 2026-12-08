import { describe, expect, it } from 'vitest'
import { buildChatBody } from '../src/doubao-upstream.ts'
import {
  imagesOfContent,
  lastUserImages,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_TURN,
  MAX_INBOUND_BODY_BYTES,
} from '../src/doubao-image-input.ts'
import { supportsImageInput, discoverDoubaoModels } from '../src/doubao-catalog.ts'

/** Smallest valid 1x1 PNG, so the data URLs in these cases are real images. */
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const dataUrl = (mime = 'image/png') => `data:${mime};base64,${PNG_1X1}`

/** The blocks of the first message, for readability below. */
function blocks(body: ReturnType<typeof buildChatBody>): Array<Record<string, unknown>> {
  return (body.messages[0] as unknown as { content_block: Array<Record<string, unknown>> }).content_block
}

describe('image attachments in the request body', () => {
  it('sends no attachment block at all when the turn carries no image', () => {
    const body = buildChatBody('hello')
    expect(blocks(body).every(block => block.block_type !== 10052)).toBe(true)
    expect(blocks(body).length).toBe(1)
  })

  it('sends an empty list as no block, not as an empty block', () => {
    const body = buildChatBody('hello', { images: [] })
    expect(blocks(body).every(block => block.block_type !== 10052)).toBe(true)
  })

  it('places the attachment BESIDE the text block, never inside it', () => {
    const body = buildChatBody('这张图是什么颜色', {
      images: [{ uri: 'tos-cn-i-a9rns2rl98/abc.png', name: 'a.png', width: 64, height: 64, format: 'png' }],
    })
    const list = blocks(body)
    expect(list.map(block => block.block_type)).toEqual([10000, 10052])
    // The text block must stay byte-identical to a text-only turn's.
    const text = list[0].content as { text_block: { text: string } }
    expect(text.text_block.text).toBe('这张图是什么颜色')
    const attachment = list[1].content as { attachment_block: { attachments: Array<Record<string, unknown>> } }
    const [one] = attachment.attachment_block.attachments
    expect(one.type).toBe(1)
    expect(one.parse_state).toBe(0)
    expect(one.review_state).toBe(1)
    expect(one.upload_status).toBe(1)
    expect(one.progress).toBe(100)
    expect((one.image as { uri: string }).uri).toBe('tos-cn-i-a9rns2rl98/abc.png')
  })

  it('gives each attachment its own identifier', () => {
    const body = buildChatBody('two', {
      images: [
        { uri: 'tos-cn-i-a9rns2rl98/a.png' },
        { uri: 'tos-cn-i-a9rns2rl98/b.png' },
      ],
    })
    const attachment = blocks(body)[1].content as { attachment_block: { attachments: Array<{ identifier: string }> } }
    const ids = attachment.attachment_block.attachments.map(one => one.identifier)
    expect(new Set(ids).size).toBe(2)
  })
})

describe('reading images out of an inbound turn', () => {
  it('decodes the data-URL shape pi-ai actually sends', () => {
    const found = imagesOfContent([{ type: 'text', text: 'x' }, { type: 'image', image: dataUrl() }])
    expect(found.length).toBe(1)
    expect(found[0].format).toBe('png')
    expect(found[0].bytes.length).toBeGreaterThan(0)
  })

  it('decodes the nested base64 source shape too', () => {
    const found = imagesOfContent([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: PNG_1X1 } }])
    expect(found.length).toBe(1)
    expect(found[0].format).toBe('jpeg')
  })

  it('ignores a remote URL instead of fetching it', () => {
    expect(imagesOfContent([{ type: 'image', image_url: 'https://example.com/a.png' }]).length).toBe(0)
  })

  it('ignores non-image parts and junk', () => {
    expect(imagesOfContent('not an array').length).toBe(0)
    expect(imagesOfContent([null, 3, { type: 'text', text: 'x' }]).length).toBe(0)
    expect(imagesOfContent([{ type: 'image', image: 'data:image/png,not-base64' }]).length).toBe(0)
  })

  it('caps how many images one turn may carry', () => {
    const many = Array.from({ length: MAX_IMAGES_PER_TURN + 4 }, () => ({ type: 'image', image: dataUrl() }))
    expect(imagesOfContent(many).length).toBe(MAX_IMAGES_PER_TURN)
  })

  it('takes the newest user message and never an older one', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'old' }, { type: 'image', image: dataUrl() }] },
      { role: 'assistant', content: 'answered' },
      { role: 'user', content: 'plain follow-up' },
    ]
    expect(lastUserImages(messages).length).toBe(0)
  })

  it('finds the image when the newest user message is the one carrying it', () => {
    const messages = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'answered' },
      { role: 'user', content: [{ type: 'text', text: 'this one' }, { type: 'image', image: dataUrl() }] },
    ]
    expect(lastUserImages(messages).length).toBe(1)
  })
})

describe('multimodal inbound budget', () => {
  it('admits the declared six 10 MiB images after base64 expansion plus text', () => {
    const encodedImages = MAX_IMAGES_PER_TURN * 4 * Math.ceil(MAX_IMAGE_BYTES / 3)
    const textAndImages = 4 * 1024 * 1024 + encodedImages
    expect(MAX_INBOUND_BODY_BYTES).toBeGreaterThan(textAndImages)
    // The allowance remains bounded: framing overhead is only 64 KiB.
    expect(MAX_INBOUND_BODY_BYTES).toBe(textAndImages + 64 * 1024)
  })
})

describe('vision capability is declared per model', () => {
  it('marks the measured vision models and nothing else', () => {
    expect(supportsImageInput('0')).toBe(true)
    expect(supportsImageInput('9')).toBe(true)
    expect(supportsImageInput('seed-lite-7b')).toBe(false)
    expect(supportsImageInput(undefined)).toBe(false)
  })

  it('advertises image input only where the capability is real', () => {
    const byId = new Map(discoverDoubaoModels().map(model => [model.id, model.inputModalities]))
    expect(byId.get('0')).toEqual(['text', 'image'])
    expect(byId.get('seed-lite-7b')).toEqual(['text'])
  })
})
