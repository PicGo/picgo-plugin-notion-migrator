import path from 'node:path'
import type { NotionBlock, NotionFileObject } from './notion/types'

/**
 * Kinds of Notion-hosted files the migrator can move. v1 handles image blocks only.
 * TODO: `file`, `pdf`, `video`, `audio` blocks, page covers and `files` database properties.
 */
export type MediaKind = 'image'

export interface HostedFile {
  /** Presigned download URL; expires about an hour after it was returned. */
  url: string
  expiryTime?: string
  /** Host + path of the presigned URL. Stable for one uploaded file, so it identifies it across runs. */
  fileKey: string
  fileName: string
  /** Lower-cased extension with the dot, or '' when unknown. */
  ext: string
}

export interface MediaExtractor {
  kind: MediaKind
  /** Returns the Notion-hosted file of a block, or null if the block links an external URL or isn't hosted by Notion. */
  hostedFile: (block: NotionBlock) => HostedFile | null
  /** The PATCH body that points the same block at an external URL. */
  patchBody: (url: string) => Record<string, unknown>
  /** The external URL a block points at, or undefined if it isn't external. */
  externalUrl: (block: NotionBlock) => string | undefined
  /** Plain text of the caption, '' when there is none. */
  captionText: (block: NotionBlock) => string
}

const hostedFileOf = (obj: NotionFileObject | undefined): HostedFile | null => {
  if (obj?.type !== 'file' || !obj.file?.url) {
    return null
  }
  return describeHostedUrl(obj.file.url, obj.name, obj.file.expiry_time)
}

export const describeHostedUrl = (url: string, name?: string, expiryTime?: string): HostedFile => {
  let fileKey = url.split('?')[0]
  let fileName = name ?? ''
  try {
    const parsed = new URL(url)
    fileKey = `${parsed.host}${parsed.pathname}`
    if (!fileName) {
      const last = parsed.pathname.split('/').filter(Boolean).pop() ?? ''
      try {
        fileName = decodeURIComponent(last)
      } catch {
        fileName = last
      }
    }
  } catch {
    // keep the raw value
  }
  return {
    url,
    expiryTime,
    fileKey,
    fileName,
    ext: path.extname(fileName).toLowerCase()
  }
}

/**
 * Only the new URL is sent. Verified against the live API (2026-03-11): the block keeps its id, caption (styles, links and
 * colors included) and comments. Re-sending the caption is worse: explicit default annotations turn a gray caption black.
 * The body has no `type`: Notion infers it from the key.
 */
export const buildImageExternalPatch = (url: string): { image: { external: { url: string } } } => ({
  image: { external: { url } }
})

const imageExtractor: MediaExtractor = {
  kind: 'image',
  hostedFile: block => block.type === 'image' ? hostedFileOf(block.image) : null,
  patchBody: buildImageExternalPatch,
  externalUrl: block => block?.type === 'image' && block.image?.type === 'external' ? block.image.external?.url ?? '' : undefined,
  captionText: block => (block?.image?.caption ?? []).map(t => t.plain_text ?? '').join('')
}

export const EXTRACTORS: Record<string, MediaExtractor> = {
  image: imageExtractor
}

export const extractorFor = (blockType: string): MediaExtractor | undefined => EXTRACTORS[blockType]

/** Extensions Notion's API docs list for external image blocks. */
export const SUPPORTED_IMAGE_EXTS = new Set(['.bmp', '.gif', '.heic', '.jpeg', '.jpg', '.png', '.svg', '.tif', '.tiff'])
/** Not in the API list but rendered by the Notion app; migrated with a warning. */
export const WARN_IMAGE_EXTS = new Set(['.webp'])
/** Not listed anywhere by Notion; skipped so a working image is never replaced by one that may not render. */
export const SKIP_IMAGE_EXTS = new Set(['.avif'])

export type ExtVerdict = 'ok' | 'warn' | 'skip'

export const imageExtVerdict = (ext: string): ExtVerdict => {
  const e = ext.toLowerCase()
  if (SUPPORTED_IMAGE_EXTS.has(e)) {
    return 'ok'
  }
  if (SKIP_IMAGE_EXTS.has(e)) {
    return 'skip'
  }
  return 'warn'
}

/** Notion rejects external URLs longer than this. */
export const MAX_EXTERNAL_URL_LENGTH = 2000

/**
 * Checks the URL the image host returned before writing it into Notion.
 * Returns a reason when it can't be used, or undefined.
 */
export const invalidExternalUrlReason = (url: string): string | undefined => {
  if (!/^https?:\/\//i.test(url)) {
    return `not an http(s) URL: ${url}`
  }
  if (url.length > MAX_EXTERNAL_URL_LENGTH) {
    return `URL longer than ${MAX_EXTERNAL_URL_LENGTH} characters`
  }
  let ext: string
  try {
    ext = path.extname(new URL(url).pathname).toLowerCase()
  } catch {
    return `invalid URL: ${url}`
  }
  if (SKIP_IMAGE_EXTS.has(ext)) {
    return `uploaded URL ends with ${ext}, which Notion may not render`
  }
  return undefined
}

export const guessExtFromContentType = (contentType: string | undefined): string => {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase()
  const map: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
    'image/tiff': '.tiff',
    'image/heic': '.heic',
    'image/avif': '.avif'
  }
  return map[type] ?? ''
}
