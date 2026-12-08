/**
 * Vision input: turn the image parts of an inbound turn into Doubao attachments.
 *
 * Doubao's chat endpoint has NO image channel of its own — not base64, not a URL
 * field. An image is a separate `block_type: 10052` block that names a resource
 * `uri` the object store already holds, and that uri can only be produced by an
 * upload whose signature the server mints per file. So vision is inherently a
 * two-step turn: upload through the official page, then send the block.
 *
 * This module owns step one's bookkeeping — which parts are images, what the
 * bytes are, and the resulting uri — and deliberately owns none of the HTTP.
 *
 * @module dsh-connect-doubao-plus/image-input
 */
import { uploadImagesViaPage } from './doubao-browser-relay.ts'
import { browserRelayAvailable } from './doubao-browser-relay.ts'
import type { DoubaoImageAttachment } from './doubao-upstream.ts'

/** Hard cap per image, matching what the official composer accepts. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** How many images one turn may carry; the composer attaches at most this many. */
export const MAX_IMAGES_PER_TURN = 6

/**
 * Largest inbound JSON body the shim may accept without rejecting a declared
 * multimodal turn before its decoder runs. Base64 needs 4 * ceil(bytes / 3)
 * characters per image; the extra 4 MiB preserves the existing text allowance
 * and 64 KiB covers data-URL headers and JSON framing.
 */
export const MAX_INBOUND_BODY_BYTES = 4 * 1024 * 1024
  + MAX_IMAGES_PER_TURN * 4 * Math.ceil(MAX_IMAGE_BYTES / 3)
  + 64 * 1024

/** One image decoded out of an inbound content part. */
export interface InboundImage {
  bytes: Uint8Array
  /** Wire format: `png` | `jpeg` | `webp` | `gif`. */
  format: string
  mime: string
}

const FORMAT_OF_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
}

/**
 * Decode a `data:` URL into bytes.
 *
 * pi-ai hands images over inline as base64 data URLs, so there is no file path
 * to read and no network fetch to make. An http(s) URL is refused rather than
 * fetched: the shim would be pulling an arbitrary remote resource on behalf of
 * a page, and Doubao only ever needed the bytes.
 */
function decodeImageUrl(url: string): InboundImage | undefined {
  if (!url.startsWith('data:')) return undefined
  const comma = url.indexOf(',')
  if (comma === -1) return undefined
  const header = url.slice(5, comma)
  if (!header.includes('base64')) return undefined
  const mime = header.split(';')[0] || 'image/png'
  const format = FORMAT_OF_MIME[mime]
  if (format === undefined) return undefined
  let bytes: Uint8Array
  try {
    bytes = Buffer.from(url.slice(comma + 1), 'base64')
  } catch {
    return undefined
  }
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return undefined
  return { bytes, format, mime }
}

/**
 * Every image carried by one message's content.
 *
 * Accepts BOTH shapes pi-ai produces, because which one arrives depends on the
 * provider route rather than on this plugin: `{type:'image', image:'data:…'}`
 * and `{type:'image', source:{type:'base64', media_type, data}}`.
 */
export function imagesOfContent(content: unknown): InboundImage[] {
  if (!Array.isArray(content)) return []
  const found: InboundImage[] = []
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue
    const record = part as Record<string, unknown>
    if (record.type !== 'image' && record.type !== 'image_url' && record.type !== 'input_image') continue
    const candidates: unknown[] = []
    if (typeof record.image === 'string') candidates.push(record.image)
    if (typeof record.url === 'string') candidates.push(record.url)
    const imageUrl = record.image_url
    if (typeof imageUrl === 'string') candidates.push(imageUrl)
    else if (imageUrl !== null && typeof imageUrl === 'object') {
      const nested = (imageUrl as Record<string, unknown>).url
      if (typeof nested === 'string') candidates.push(nested)
    }
    const source = record.source
    if (source !== null && typeof source === 'object') {
      const s = source as Record<string, unknown>
      if (s.type === 'base64' && typeof s.data === 'string') {
        const mime = typeof s.media_type === 'string' ? s.media_type : 'image/png'
        const format = FORMAT_OF_MIME[mime]
        if (format !== undefined) {
          const bytes = Buffer.from(s.data, 'base64')
          if (bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES) found.push({ bytes, format, mime })
          continue
        }
      }
      if (typeof s.url === 'string') candidates.push(s.url)
    }
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue
      const decoded = decodeImageUrl(candidate)
      if (decoded !== undefined) { found.push(decoded); break }
    }
  }
  return found.slice(0, MAX_IMAGES_PER_TURN)
}

/**
 * The images of the NEWEST user message only.
 *
 * Older turns' images are not re-uploaded. Doubao keeps them in the thread when
 * the same conversation continues, and on a fresh conversation they would be
 * stale context the model was never asked about — either way re-sending them
 * costs an upload per turn for no answer.
 */
export function lastUserImages(messages: unknown): InboundImage[] {
  if (!Array.isArray(messages)) return []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: unknown; content?: unknown } | undefined
    if (message?.role !== 'user') continue
    // FIRST user message found is the newest one, and its answer is final: a
    // text-only follow-up ('what did you say?') must not drag an earlier
    // picture back into an upload it does not need.
    return imagesOfContent(message.content)
  }
  return []
}

/** Why a turn with images cannot be served, in the user's words. */
export const IMAGE_UPLOAD_UNAVAILABLE = '图片输入需要官方浏览器通道：请先运行一次插件里的「打开官方页面」或保持 relay 可用，然后重试。'

/**
 * Upload every image of this turn and return the attachment references.
 *
 * Serialised by design: the page has one composer and one uploader, so two
 * concurrent drops would race for it. The relay already funnels turns the same
 * way, and an upload is far cheaper than a turn.
 */
export async function uploadInboundImages(
  images: readonly InboundImage[],
  options: { signal?: AbortSignal } = {},
): Promise<DoubaoImageAttachment[]> {
  if (images.length === 0) return []
  if (!browserRelayAvailable()) throw new Error(IMAGE_UPLOAD_UNAVAILABLE)
  // One queue item for the WHOLE turn: another request cannot take the composer
  // between two of these images, and cancellation skips every remaining upload.
  const uploaded = await uploadImagesViaPage(
    images.map(image => ({ bytes: image.bytes, extension: image.format })),
    options,
  )
  return uploaded.map((upload, index) => {
    const image = images[index] as InboundImage
    return { uri: upload.uri, name: `image.${image.format}`, format: image.format }
  })
}
