import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { homeDir } from './doubao-profile.ts'
import type { DoubaoImage } from './doubao-upstream.ts'

/**
 * Render generated images as Markdown so they survive a text-only transport.
 *
 * The OpenAI surface pi-ai speaks has no image part on the assistant side, so
 * the URL in text is what reaches the user — and it is also what makes the
 * Harness able to download the file afterwards.
 */
export function imageMarkdown(images: readonly DoubaoImage[]): string {
  if (images.length === 0) return ''
  return images
    .map((image, i) => `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`)
    .join('\n\n')
}

/**
 * Where generated pictures are kept.
 *
 * `DSH_DOUBAO_IMAGES_DIR` overrides it — for a small system drive, a roaming
 * profile, or a test fixture. The default sits next to the credential cache so
 * the whole plugin owns one directory under `~/.dsh`.
 */
export function imageCacheDir(): string {
  const override = process.env.DSH_DOUBAO_IMAGES_DIR?.trim()
  return override !== undefined && override !== '' ? override : join(homeDir(), '.dsh', 'doubao-images')
}

/** Per-download deadline. A CDN that goes quiet used to hang the turn forever. */
const IMAGE_DOWNLOAD_TIMEOUT_MS = 20_000

/**
 * Largest single picture worth keeping.
 *
 * A 2048×2048 JPEG is well under 8 MB; 24 MB is enough head-room for a
 * lossless take while still bounding what one upstream response can pin on
 * disk. Past the cap the picture is dropped and the URL stays in its place.
 */
const IMAGE_MAX_BYTES = 24 * 1024 * 1024

/**
 * How many pictures one turn will save locally.
 *
 * The rest keep their (already Markdown-safe) URLs: a runaway creation block
 * with fifty images is a bug upstream, not a reason to start fifty downloads.
 */
const IMAGE_MAX_EMBEDDED = 8

/** Pictures older than this are pruned at startup. */
const IMAGE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000
/**
 * And an abandoned download is given up on much sooner.
 *
 * A `.part` file means the process died (or the socket did) between `create`
 * and `rename`; nobody will ever reference it, so keeping it for the full
 * picture lifetime only wastes the disk it occupies.
 */
const IMAGE_PART_TTL_MS = 24 * 60 * 60 * 1000
/** And the directory as a whole is kept under this. */
const IMAGE_CACHE_MAX_BYTES = 512 * 1024 * 1024

/** Stream pictures to disk and keep their links on download or storage errors. */
export async function imageMarkdownLocal(
  images: readonly DoubaoImage[],
  options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<string> {
  if (images.length === 0 || options.signal?.aborted) return ''
  const maxBytes = options.maxBytes ?? IMAGE_MAX_BYTES
  const dir = imageCacheDir()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  try {
    await mkdir(dir, { recursive: true })
  } catch {
    return imageMarkdown(images)
  }

  const parts = await Promise.all(images.map(async (image, i): Promise<string> => {
    const label = `豆包生图 ${i + 1}`
    const fallback = `![${label}](${markdownSafeUrl(image.url)})`
    if (i >= IMAGE_MAX_EMBEDDED) return fallback
    // The suffix keeps concurrent turns apart; the index keeps the pictures in
    // the order Doubao produced them.
    const file = join(dir, `doubao-${stamp}-${randomBytes(3).toString('hex')}-${i + 1}.png`)
    const temp = `${file}.part`
    try {
      const timeout = AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS)
      const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
      signal.throwIfAborted()
      const res = await fetch(image.url, { signal })
      if (res.body === null) return fallback
      if (!res.ok) {
        await res.body.cancel().catch(() => {})
        return fallback
      }
      let received = 0
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length
          if (received > maxBytes) {
            callback(new Error('image exceeds the local cache size cap'))
            return
          }
          callback(null, chunk)
        },
      })
      const source = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0])
      await pipeline(source, meter, createWriteStream(temp), { signal })
      signal.throwIfAborted()
      if (received === 0) {
        await rm(temp, { force: true }).catch(() => {})
        return fallback
      }
      await rename(temp, file)
      return `![${label}](${file.replace(/\\/g, '/')})`
    } catch {
      // Timeout, aborted body, size cap, unwritable disk: leave the URL.
      await rm(temp, { force: true }).catch(() => {})
      return fallback
    }
  }))
  return parts.join('\n\n')
}

/**
 * Trim the picture cache: age first, then total size.
 *
 * Both bounds exist because the directory is otherwise unbounded — a heavy
 * image user accumulates hundreds of megabytes that nothing ever revisits,
 * and it lives in the user's home directory rather than under any store
 * with an eviction policy. Pruning runs at plugin startup (never on the
 * request path) and only touches files this plugin writes, including
 * abandoned `.part` leftovers.
 *
 * Returns `{ removed, keptBytes }` for the diagnostics line; failures are
 * swallowed because a cache that cannot be cleaned must not stop the plugin.
 */
export async function pruneImageCache(options: {
  dir?: string
  now?: number
  ttlMs?: number
  maxBytes?: number
} = {}): Promise<{ removed: number; keptBytes: number }> {
  const dir = options.dir ?? imageCacheDir()
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? IMAGE_CACHE_TTL_MS
  const maxBytes = options.maxBytes ?? IMAGE_CACHE_MAX_BYTES
  let removed = 0
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    const kept: Array<{ path: string; size: number; mtimeMs: number }> = []
    for (const entry of entries) {
      if (!entry.isFile() || !/^doubao-.*\.(png|part)$/.test(entry.name)) continue
      const path = join(dir, entry.name)
      try {
        const info = await stat(path)
        const ageLimit = entry.name.endsWith('.part') ? Math.min(ttlMs, IMAGE_PART_TTL_MS) : ttlMs
        if (now - info.mtimeMs > ageLimit) {
          await rm(path, { force: true })
          removed += 1
          continue
        }
        kept.push({ path, size: info.size, mtimeMs: info.mtimeMs })
      } catch {
        // Vanished or unreadable between readdir and stat: nothing to do.
      }
    }
    let keptBytes = kept.reduce((total, file) => total + file.size, 0)
    if (keptBytes > maxBytes) {
      // Oldest first: the newest pictures are the ones a session still references.
      kept.sort((a, b) => a.mtimeMs - b.mtimeMs)
      for (const file of kept) {
        if (keptBytes <= maxBytes) break
        try {
          await rm(file.path, { force: true })
          keptBytes -= file.size
          removed += 1
        } catch {
          /* best effort */
        }
      }
    }
    return { removed, keptBytes }
  } catch {
    // No directory yet, or unreadable: nothing cached, nothing to prune.
    return { removed, keptBytes: 0 }
  }
}

/**
 * IMAGEGEN_URL_SAFE: make a CDN URL survive Markdown link parsing.
 *
 * Doubao's signed URLs carry `~tplv-…` and `x-signature=…%3D`. A bare `~` is the
 * strikethrough marker, so the link breaks and the Harness renders
 * 「图片无法预览：*」 instead of the picture. Percent-encoding the path segment
 * keeps the bytes identical while removing the ambiguous characters.
 */
function markdownSafeUrl(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return ''
  // Split query off so its separators are not re-encoded.
  const q = raw.indexOf('?')
  const path = q === -1 ? raw : raw.slice(0, q)
  const query = q === -1 ? '' : raw.slice(q)
  const safePath = path.replace(/~/g, '%7E').replace(/\(/g, '%28').replace(/\)/g, '%29')
  const safeQuery = query.replace(/\(/g, '%28').replace(/\)/g, '%29')
  return safePath + safeQuery
}
