import type { HttpTransport } from './notion/http'

/**
 * Asks Notion's file storage for the size of a file without downloading it.
 * Presigned URLs are signed for GET, so this sends `Range: bytes=0-0` instead of HEAD and reads the
 * total from `Content-Range`. Returns undefined when the server doesn't say.
 */
export const fetchFileSize = async (transport: HttpTransport, url: string, signal?: AbortSignal): Promise<number | undefined> => {
  try {
    const res = await transport({ method: 'GET', url, headers: { Range: 'bytes=0-0' }, responseType: 'buffer', signal, timeoutMs: 30000 })
    const range = res.headers['content-range']
    const total = range ? /\/(\d+)\s*$/.exec(range)?.[1] : undefined
    if (total) {
      return Number(total)
    }
    if (res.status === 200 && res.headers['content-length']) {
      return Number(res.headers['content-length'])
    }
  } catch {
    // size is optional
  }
  return undefined
}

export const formatBytes = (bytes: number | undefined): string => {
  if (bytes === undefined || !Number.isFinite(bytes)) {
    return '-'
  }
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}
