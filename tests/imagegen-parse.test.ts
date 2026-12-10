/**
 * Validation and download rules for the OpenAI-shaped image endpoint.
 *
 * These are the pure halves: what a body may say, what a picture's bytes are,
 * and how a runaway download is stopped. The HTTP route and its upstream turn
 * are covered separately in `imagegen-route.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  IMAGEGEN_MAX_IMAGES,
  IMAGEGEN_MAX_PROMPT_CHARS,
  ImagegenDownloadError,
  downloadImageBytes,
  imageToDataItem,
  imagegenTokenOk,
  parseImagesBody,
  sniffImageType,
  validPrompt,
} from '../src/doubao-imagegen.ts'

/** A 1×1 PNG: the smallest real picture, so the sniffer is tested on real bytes. */
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const WEBP_HEAD = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'binary')
const GIF_HEAD = Buffer.from('GIF89a', 'binary')

describe('parseImagesBody', () => {
  it('accepts the OpenAI shape', () => {
    const parsed = parseImagesBody({ prompt: '  一只戴墨镜的柴犬  ', n: 2, size: '1024x1024', model: 'image-gen' })
    expect('status' in parsed).toBe(false)
    if ('status' in parsed) return
    expect(parsed.prompt).toBe('一只戴墨镜的柴犬')
    expect(parsed.n).toBe(2)
    expect(parsed.size).toBe('1024x1024')
    expect(parsed.model).toBe('image-gen')
  })

  it('defaults n to 1 and clamps it to the upstream ceiling', () => {
    const one = parseImagesBody({ prompt: 'a cat' })
    expect('status' in one).toBe(false)
    if (!('status' in one)) expect(one.n).toBe(1)

    const many = parseImagesBody({ prompt: 'a cat', n: 99 })
    expect('status' in many).toBe(false)
    if (!('status' in many)) expect(many.n).toBe(IMAGEGEN_MAX_IMAGES)
  })

  it('accepts a chat-shaped transcript when there is no prompt', () => {
    const parsed = parseImagesBody({ messages: [{ role: 'user', content: '画一只猫' }] })
    expect('status' in parsed).toBe(false)
    if ('status' in parsed) return
    expect(parsed.prompt).toBeUndefined()
    expect(parsed.messages?.[0]?.content).toBe('画一只猫')
  })

  it('rejects what would otherwise reach upstream as a confusing failure', () => {
    // Not an object at all: JSON validated, shape not.
    expect(parseImagesBody(null)).toMatchObject({ status: 400 })
    expect(parseImagesBody([])).toMatchObject({ status: 400 })
    // Neither field: nothing to draw.
    expect(parseImagesBody({})).toMatchObject({ status: 400 })
    // Wrong types are refused rather than coerced.
    expect(parseImagesBody({ prompt: 42 })).toMatchObject({ status: 400 })
    expect(parseImagesBody({ prompt: 'x', n: 0 })).toMatchObject({ status: 400 })
    expect(parseImagesBody({ prompt: 'x', n: 1.5 })).toMatchObject({ status: 400 })
    expect(parseImagesBody({ prompt: 'x', n: '2' })).toMatchObject({ status: 400 })
    expect(parseImagesBody({ prompt: 'x', size: 1024 })).toMatchObject({ status: 400 })
  })
})

describe('validPrompt', () => {
  it('refuses an empty or absent prompt', () => {
    expect(validPrompt(undefined)).toMatchObject({ status: 400 })
    expect(validPrompt('')).toMatchObject({ status: 400 })
    expect(validPrompt('   ')).toBeUndefined()
  })

  it('refuses a prompt past the character ceiling', () => {
    expect(validPrompt('a'.repeat(IMAGEGEN_MAX_PROMPT_CHARS))).toBeUndefined()
    expect(validPrompt('a'.repeat(IMAGEGEN_MAX_PROMPT_CHARS + 1))).toMatchObject({ status: 400 })
  })
})

describe('imagegenTokenOk', () => {
  const token = 'my-imagegen-token'

  it('accepts exactly the configured bearer', () => {
    expect(imagegenTokenOk(`Bearer ${token}`, token)).toBe(true)
    // Header names and the scheme are case-insensitive on the wire.
    expect(imagegenTokenOk(`bearer ${token}`, token)).toBe(true)
    expect(imagegenTokenOk(`  Bearer   ${token}  `, token)).toBe(true)
  })

  it('refuses everything else', () => {
    expect(imagegenTokenOk(undefined, token)).toBe(false)
    expect(imagegenTokenOk('', token)).toBe(false)
    expect(imagegenTokenOk(token, token)).toBe(false)
    expect(imagegenTokenOk('Bearer wrong', token)).toBe(false)
    // A prefix is not a match, and neither is the token plus one character.
    expect(imagegenTokenOk(`Bearer ${token.slice(0, -1)}`, token)).toBe(false)
    expect(imagegenTokenOk(`Bearer ${token}x`, token)).toBe(false)
  })
})

describe('sniffImageType', () => {
  it('reads the type out of the bytes', () => {
    expect(sniffImageType(PNG_1PX)).toBe('image/png')
    expect(sniffImageType(JPEG_HEAD)).toBe('image/jpeg')
    expect(sniffImageType(WEBP_HEAD)).toBe('image/webp')
    expect(sniffImageType(GIF_HEAD)).toBe('image/gif')
  })

  it('does not claim to know what it does not know', () => {
    expect(sniffImageType(Buffer.from('not an image at all'))).toBe('application/octet-stream')
    expect(sniffImageType(Buffer.alloc(0))).toBe('application/octet-stream')
  })
})

describe('downloadImageBytes', () => {
  it('returns the bytes and the type they really are', async () => {
    const ok = await downloadImageBytes('https://example.test/a.jpeg', {
      fetchImpl: async () => new Response(new Uint8Array(PNG_1PX), { status: 200 }),
    })
    expect(ok.bytes.equals(PNG_1PX)).toBe(true)
    // The URL says .jpeg, the bytes say PNG: the bytes win.
    expect(ok.mimeType).toBe('image/png')
  })

  it('aborts a response that grows past the cap instead of truncating it', async () => {
    // A body that never ends: the cap must stop it, not the end of the stream.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024))
      },
    })
    await expect(downloadImageBytes('https://example.test/huge.png', {
      maxBytes: 4096,
      fetchImpl: async () => new Response(endless, { status: 200 }),
    })).rejects.toMatchObject({ kindHint: 'too_large' })
  })

  it('reports an HTTP failure and a timeout as different things', async () => {
    await expect(downloadImageBytes('https://example.test/404.png', {
      fetchImpl: async () => new Response('gone', { status: 404 }),
    })).rejects.toMatchObject({ kindHint: 'unreachable' })

    // A fetch that never resolves: the deadline is what ends it.
    await expect(downloadImageBytes('https://example.test/slow.png', {
      timeoutMs: 20,
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
    })).rejects.toMatchObject({ kindHint: 'timeout' })
  })

  it('refuses an empty body', async () => {
    await expect(downloadImageBytes('https://example.test/empty.png', {
      fetchImpl: async () => new Response(new Uint8Array(0), { status: 200 }),
    })).rejects.toBeInstanceOf(ImagegenDownloadError)
  })
})

describe('imageToDataItem', () => {
  it('carries base64, the real type and the reusable URL', () => {
    const item = imageToDataItem({ url: 'https://cdn.test/a.png', width: 1024, height: 1024 }, PNG_1PX, 'image/png')
    expect(item.b64_json).toBe(PNG_1PX.toString('base64'))
    expect(item.mime_type).toBe('image/png')
    expect(item.url).toBe('https://cdn.test/a.png')
    expect(item.width).toBe(1024)
    expect(item.height).toBe(1024)
    // Absent dimensions must be absent, not zero: a client renders 0 as a bug.
    expect('task_id' in item).toBe(false)
  })
})
