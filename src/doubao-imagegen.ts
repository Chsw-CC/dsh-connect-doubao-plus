/**
 * OpenAI-shaped image generation for the Doubao plugin.
 *
 * WHAT THIS ADDS. The plugin already generates pictures: the catalog carries an
 * `image-gen` entry and the chat route runs that turn under Doubao's `imageGen`
 * skill (`input_skill: {skill_id:"3", skill_type:3}`), which answers with a real
 * creation block (`rc_gen_image/*.jpeg` from Seedream). What it could NOT do is
 * serve a client that speaks OpenAI's IMAGE endpoint instead of its CHAT
 * endpoint: `dsh-image-gen` and every other `/v1/images/generations` consumer
 * posts a `{prompt, n, size}` body and reads `data[].b64_json`, and the shim
 * answered that with `404 unsupported route`. Those consumers therefore had to
 * bolt on a separate bridge plugin with its own loopback server, its own login
 * reading and its own quota accounting.
 *
 * This module closes that gap inside the plugin: the same Doubao session, the
 * same account pool, the same quota gate and the same statistics now answer the
 * images endpoint too.
 *
 * WHAT IS DELIBERATELY NOT CLAIMED. Doubao's `imageGen` skill takes no size or
 * aspect-ratio parameter — the server decides the picture's dimensions, and the
 * creation block reports them back. So a caller asking for `1024x1024` gets what
 * Doubao drew, with the real `width` / `height` reported and `size_applied:
 * false` next to the echoed request. Inventing a client-side resize to make the
 * answer LOOK honoured would hide the truth behind a resample.
 *
 * SECURITY. This module is transport-free: it validates a body, sniffs bytes and
 * compares a bearer. The HTTP half lives in ./doubao-shim.ts, where the inbound
 * hardening (loopback bind, Host/Origin checks) already applies to every route.
 *
 * @module dsh-connect-doubao-plus/imagegen
 */
import { timingSafeEqual } from 'node:crypto'

/* The two settings this feature reads (`imagegenPort`, `imagegenToken`) are declared in ./doubao-config.ts. */

/** The OpenAI image-generation route the shim answers. */
export const IMAGEGEN_PATH = '/v1/images/generations'

/** Model discovery and credential checks for OpenAI-compatible image clients. */
export const IMAGEGEN_MODELS_PATH = '/v1/models'

/** Chat-completion-shaped alias: some image clients post here with a bare prompt. */
export const IMAGEGEN_ALT_PATH = '/v1/images'

/**
 * Picture count one request may ask for.
 *
 * Doubao draws at most four creations in one turn (measured on the app's own
 * 「生图」 flow), so this is the upstream ceiling, not an invented budget.
 */
export const IMAGEGEN_MAX_IMAGES = 4

/** Per-download deadline. A CDN that goes quiet must not hold the request. */
export const IMAGEGEN_DOWNLOAD_TIMEOUT_MS = 30_000

/**
 * Largest single picture worth returning as base64.
 *
 * Matches the local markdown cache's own ceiling (24 MiB) so the two paths cap a
 * download the same way: a 2048×2048 lossless take fits with head-room, and a
 * runaway response cannot pin arbitrary bytes on the host process.
 */
export const IMAGEGEN_MAX_IMAGE_BYTES = 24 * 1024 * 1024

/** Longest prompt worth sending; Doubao's own byte ceiling is far above this. */
export const IMAGEGEN_MAX_PROMPT_CHARS = 8_000

/** Result of reading an images request body. */
export interface ImagesRequest {
  /**
   * The prompt, or `undefined` when the body carried a chat-shaped `messages`
   * transcript instead. The caller extracts it with the same rule image turns
   * already use (the newest user message, framework prose dropped) and a still
   * empty result is a 400.
   */
  prompt: string | undefined
  /**
   * The transcript, present when the body carried `messages` instead of
   * `prompt`. Reduced by the caller with the same rule image chat turns use.
   */
  messages: Array<{ role?: string; content?: unknown }> | undefined
  /** How many pictures to produce, already clamped to `maxImages`. */
  n: number
  /** Echoed back to the caller; Doubao does not honour it. */
  size: string | undefined
  /** Requested model id, kept only for the response's `model` field. */
  model: string | undefined
}

/** A rejection the caller must turn into an OpenAI error envelope. */
export interface ImagesRequestError {
  status: number
  code: string
  message: string
}

/**
 * Validate an `/v1/images/generations` body.
 *
 * Deliberately permissive about WHICH field carries the prompt (`prompt`, or a
 * `messages` transcript) and strict about everything that reaches upstream:
 * a non-string prompt, a count of zero, and an over-long prompt all fail here
 * rather than becoming a confusing upstream rejection after quota was spent.
 */
export function parseImagesBody(raw: unknown, maxImages = IMAGEGEN_MAX_IMAGES): ImagesRequest | ImagesRequestError {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 400, code: 'invalid_request', message: 'request body must be a JSON object' }
  }
  const body = raw as Record<string, unknown>

  const rawPrompt = body.prompt
  let prompt: string | undefined
  if (rawPrompt !== undefined) {
    if (typeof rawPrompt !== 'string') {
      return { status: 400, code: 'invalid_request', message: 'prompt must be a string' }
    }
    prompt = rawPrompt.trim()
  } else if (!Array.isArray(body.messages)) {
    return { status: 400, code: 'invalid_request', message: 'prompt is required' }
  }

  const rawCount = body.n
  let n = 1
  if (rawCount !== undefined) {
    if (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 1) {
      return { status: 400, code: 'invalid_request', message: 'n must be a positive integer' }
    }
    n = Math.min(rawCount, maxImages)
  }

  const rawSize = body.size
  if (rawSize !== undefined && typeof rawSize !== 'string') {
    return { status: 400, code: 'invalid_request', message: 'size must be a string' }
  }

  const rawModel = body.model
  if (rawModel !== undefined && typeof rawModel !== 'string') {
    return { status: 400, code: 'invalid_request', message: 'model must be a string' }
  }

  return {
    prompt,
    ...(Array.isArray(body.messages)
      ? { messages: body.messages as Array<{ role?: string; content?: unknown }> }
      : { messages: undefined }),
    n,
    ...(typeof rawSize === 'string' ? { size: rawSize.trim() || undefined } : { size: undefined }),
    ...(typeof rawModel === 'string' ? { model: rawModel.trim() || undefined } : { model: undefined }),
  }
}

/** A prompt that survived validation and is fit to send upstream. */
export function validPrompt(prompt: string | undefined): ImagesRequestError | undefined {
  if (prompt === undefined || prompt === '') {
    return { status: 400, code: 'invalid_request', message: 'no usable prompt content' }
  }
  if (prompt.length > IMAGEGEN_MAX_PROMPT_CHARS) {
    return {
      status: 400,
      code: 'invalid_request',
      message: `prompt is longer than ${IMAGEGEN_MAX_PROMPT_CHARS} characters`,
    }
  }
  return undefined
}

/**
 * Whether an `Authorization` header presents the configured image token.
 *
 * Constant time, like the chat route's shared secret: the comparison's cost must
 * not leak how much of the guess was right. A configured-but-empty token is
 * handled BEFORE this call (the route is disabled), so an empty bearer can never
 * match here.
 */
export function imagegenTokenOk(header: string | undefined, token: string): boolean {
  if (typeof header !== 'string') return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (match === null) return false
  const presented = Buffer.from(match[1] as string)
  const expected = Buffer.from(token)
  if (presented.length !== expected.length) return false
  return timingSafeEqual(presented, expected)
}

/** Failure classes this module distinguishes, for the caller's status mapping. */
export type ImagegenDownloadKind = 'too_large' | 'unreachable' | 'timeout'

/** A download that produced no usable picture. */
export class ImagegenDownloadError extends Error {
  readonly kindHint: ImagegenDownloadKind
  constructor(message: string, kindHint: ImagegenDownloadKind) {
    super(message)
    this.name = 'ImagegenDownloadError'
    this.kindHint = kindHint
  }
}

/**
 * Sniff a picture's media type from its magic bytes.
 *
 * The signed Doubao URLs carry no usable `Content-Type` for every asset, and a
 * base64 payload is only useful to the caller if the type next to it is the one
 * the bytes really are.
 */
export function sniffImageType(bytes: Buffer): string {
  if (bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  if (bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  return 'application/octet-stream'
}

export interface DownloadImageOptions {
  maxBytes?: number
  timeoutMs?: number
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: (url: string, init: { signal: AbortSignal }) => Promise<Response>
  /** Extra cancellation the caller already holds (client disconnect). */
  signal?: AbortSignal
}

/**
 * Fetch one generated picture into memory, capped and deadline-bound.
 *
 * Size is measured on the way in, not from `Content-Length`, because an upstream
 * that lies about the header must not be able to allocate first and refuse
 * later. Over the cap the download is aborted rather than truncated: a half a
 * picture is not a picture.
 */
export async function downloadImageBytes(
  url: string,
  options: DownloadImageOptions = {},
): Promise<{ bytes: Buffer; mimeType: string }> {
  const maxBytes = options.maxBytes ?? IMAGEGEN_MAX_IMAGE_BYTES
  const timeoutMs = options.timeoutMs ?? IMAGEGEN_DOWNLOAD_TIMEOUT_MS
  const fetchImpl = options.fetchImpl ?? ((target, init) => fetch(target, init))

  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined
    ? timeout
    : AbortSignal.any([timeout, options.signal])

  let response: Response
  try {
    response = await fetchImpl(url, { signal })
  } catch (error) {
    if (signal.aborted) {
      throw new ImagegenDownloadError(
        `下载生成图超时（${Math.round(timeoutMs / 1000)} 秒内没有完成）`,
        'timeout',
      )
    }
    throw new ImagegenDownloadError(
      `下载生成图失败：${error instanceof Error ? error.message : String(error)}`,
      'unreachable',
    )
  }

  if (!response.ok) {
    throw new ImagegenDownloadError(`下载生成图失败：HTTP ${response.status}`, 'unreachable')
  }

  const chunks: Buffer[] = []
  let received = 0
  try {
    if (response.body === null) {
      throw new ImagegenDownloadError('下载生成图失败：响应没有内容', 'unreachable')
    }
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      received += chunk.length
      if (received > maxBytes) {
        throw new ImagegenDownloadError(
          `生成图超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限，已中止`,
          'too_large',
        )
      }
      chunks.push(Buffer.from(chunk))
    }
  } catch (error) {
    if (error instanceof ImagegenDownloadError) throw error
    if (signal.aborted) {
      throw new ImagegenDownloadError(
        `下载生成图超时（${Math.round(timeoutMs / 1000)} 秒内没有完成）`,
        'timeout',
      )
    }
    throw new ImagegenDownloadError(
      `下载生成图失败：${error instanceof Error ? error.message : String(error)}`,
      'unreachable',
    )
  }

  const bytes = Buffer.concat(chunks)
  if (bytes.length === 0) {
    throw new ImagegenDownloadError('下载生成图失败：响应为空', 'unreachable')
  }
  return { bytes, mimeType: sniffImageType(bytes) }
}

/** One generated picture, in the shape OpenAI's images endpoint reports. */
export interface ImagesDataItem {
  b64_json: string
  mime_type: string
  /** The signed upstream URL, kept so the caller can re-fetch without re-drawing. */
  url: string
  width?: number
  height?: number
  task_id?: string
}

/**
 * Turn one downloaded picture into an OpenAI `data[]` entry.
 *
 * `url` is included alongside `b64_json` on purpose: the signed Doubao URLs are
 * long-lived (`x-expires` in 2037 on the captured ones), so a consumer that only
 * wanted a link never has to pay for a second generation.
 */
export function imageToDataItem(image: {
  url: string
  width?: number
  height?: number
  taskId?: string
}, bytes: Buffer, mimeType: string): ImagesDataItem {
  return {
    b64_json: bytes.toString('base64'),
    mime_type: mimeType,
    url: image.url,
    ...(image.width !== undefined ? { width: image.width } : {}),
    ...(image.height !== undefined ? { height: image.height } : {}),
    ...(image.taskId !== undefined ? { task_id: image.taskId } : {}),
  }
}
