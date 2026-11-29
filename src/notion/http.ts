import type { IPicGo } from 'picgo'

export type HttpMethod = 'GET' | 'POST' | 'PATCH'

export interface HttpRequest {
  method: HttpMethod
  url: string
  headers?: Record<string, string>
  body?: unknown
  /** `buffer` returns the raw bytes as a Buffer, `json` parses JSON when possible. */
  responseType?: 'json' | 'buffer'
  signal?: AbortSignal
  timeoutMs?: number
}

export interface HttpResponse<T = unknown> {
  status: number
  /** Lower-cased header names. */
  headers: Record<string, string | undefined>
  data: T
}

/**
 * The only thing the Notion client and the downloader need from the network.
 * It must resolve for every HTTP status and reject only for network-level failures.
 */
export type HttpTransport = <T = unknown>(req: HttpRequest) => Promise<HttpResponse<T>>

export class NetworkError extends Error {
  constructor (message: string, readonly url: string) {
    super(message)
    this.name = 'NetworkError'
  }
}

export class AbortError extends Error {
  constructor () {
    super('Aborted')
    this.name = 'AbortError'
  }
}

export const isAbortError = (e: unknown): boolean => e instanceof AbortError

export const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) {
    throw new AbortError()
  }
}

const normalizeHeaders = (headers: unknown): Record<string, string | undefined> => {
  const result: Record<string, string | undefined> = {}
  if (!headers || typeof headers !== 'object') {
    return result
  }
  const plain = typeof (headers as { toJSON?: unknown }).toJSON === 'function'
    ? (headers as { toJSON: () => Record<string, unknown> }).toJSON()
    : headers as Record<string, unknown>
  for (const [key, value] of Object.entries(plain)) {
    if (value === undefined || value === null) {
      continue
    }
    result[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : JSON.stringify(value)
  }
  return result
}

interface PicGoFullResponse {
  status?: number
  statusCode?: number
  headers?: unknown
  data?: unknown
}

type LooseRequest = (options: Record<string, unknown>) => Promise<PicGoFullResponse>

/**
 * Sends requests through `ctx.request`, so PicGo's `picBed.proxy` setting applies.
 * `validateStatus` keeps non-2xx responses (and their `Retry-After` header) instead of
 * PicGo's error wrapper, which drops the headers.
 */
export const createPicGoTransport = (ctx: IPicGo): HttpTransport => {
  const request = ctx.request as unknown as LooseRequest
  return async <T>(req: HttpRequest): Promise<HttpResponse<T>> => {
    throwIfAborted(req.signal)
    let res: PicGoFullResponse
    try {
      res = await request({
        method: req.method,
        url: req.url,
        headers: req.headers ?? {},
        data: req.body === undefined ? undefined : JSON.stringify(req.body),
        responseType: req.responseType === 'buffer' ? 'arraybuffer' : 'json',
        signal: req.signal,
        timeout: req.timeoutMs ?? 60000,
        validateStatus: () => true,
        resolveWithFullResponse: true
      })
    } catch (e) {
      if (req.signal?.aborted) {
        throw new AbortError()
      }
      const message = (e as { message?: string })?.message ?? String(e)
      throw new NetworkError(message || 'Network error', req.url)
    }
    let data: unknown = res.data
    if (req.responseType === 'buffer') {
      data = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
    } else if (typeof data === 'string' && data.length > 0) {
      try {
        data = JSON.parse(data)
      } catch {
        // leave non-JSON bodies (HTML error pages) as text
      }
    }
    return {
      status: res.status ?? res.statusCode ?? 0,
      headers: normalizeHeaders(res.headers),
      data: data as T
    }
  }
}
