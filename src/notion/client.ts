import { NetworkError, type HttpMethod, type HttpResponse, type HttpTransport, isAbortError } from './http'
import { RETRYABLE_STATUS, Throttle, backoffDelay, parseRetryAfter, sleep, type SleepFn } from './rateLimit'
import type { NotionBlock, NotionDatabase, NotionDataSource, NotionErrorBody, NotionList, NotionPage, NotionPageMarkdown, NotionUser } from './types'

export const NOTION_API_BASE = 'https://api.notion.com/v1'
export const NOTION_VERSION = '2026-03-11'

/** Notion allows 180 requests per minute (3 per second) per connection; stay a little under it. */
export const DEFAULT_REQUESTS_PER_SECOND = 2.5

export class NotionApiError extends Error {
  readonly status: number
  readonly code: string
  readonly method: string
  readonly path: string

  constructor (message: string, info: { status: number, code: string, method: string, path: string }) {
    super(message)
    this.name = 'NotionApiError'
    this.status = info.status
    this.code = info.code
    this.method = info.method
    this.path = info.path
  }

  get isNotFound (): boolean {
    return this.status === 404 || this.code === 'object_not_found'
  }
}

export interface RetryInfo {
  attempt: number
  delayMs: number
  status: number
  url: string
}

export interface RetryOptions {
  maxRetries?: number
  sleep?: SleepFn
  random?: () => number
  now?: () => number
  signal?: AbortSignal
  onRetry?: (info: RetryInfo) => void
  /** Called when the server asks to slow down, so a shared throttle can pause everyone. */
  onRetryAfter?: (ms: number) => void
}

/**
 * Runs `send` until it returns a non-retryable response. Retries 429/529/5xx and network errors,
 * waiting for `Retry-After` when the server sends it and exponential backoff otherwise.
 * Returns the last response; the caller decides whether a status is an error.
 */
export const sendWithRetry = async <T>(send: () => Promise<HttpResponse<T>>, url: string, opts: RetryOptions = {}): Promise<HttpResponse<T>> => {
  const maxRetries = opts.maxRetries ?? 5
  const sleepFn = opts.sleep ?? sleep
  for (let attempt = 0; ; attempt++) {
    let res: HttpResponse<T> | undefined
    let networkError: NetworkError | undefined
    try {
      res = await send()
    } catch (e) {
      if (isAbortError(e) || !(e instanceof NetworkError)) {
        throw e
      }
      networkError = e
    }
    if (res !== undefined && !RETRYABLE_STATUS.has(res.status)) {
      return res
    }
    if (attempt >= maxRetries) {
      if (res !== undefined) {
        return res
      }
      throw networkError ?? new NetworkError('Network error', url)
    }
    const retryAfter = res ? parseRetryAfter(res.headers['retry-after'], (opts.now ?? Date.now)()) : undefined
    const delayMs = retryAfter !== undefined
      ? retryAfter + Math.round((opts.random ?? Math.random)() * 250)
      : backoffDelay(attempt, { random: opts.random })
    if (retryAfter !== undefined) {
      opts.onRetryAfter?.(delayMs)
    }
    opts.onRetry?.({ attempt: attempt + 1, delayMs, status: res?.status ?? 0, url })
    await sleepFn(delayMs, opts.signal)
  }
}

export interface NotionClientOptions {
  token: string
  transport: HttpTransport
  baseUrl?: string
  notionVersion?: string
  requestsPerSecond?: number
  maxRetries?: number
  signal?: AbortSignal
  sleep?: SleepFn
  now?: () => number
  random?: () => number
  onRetry?: (info: RetryInfo) => void
}

/**
 * A small client for the handful of endpoints the migrator needs. Every request goes through one
 * throttle, so scanning and migrating never exceed the per-connection rate limit.
 */
export class NotionClient {
  private readonly throttle: Throttle
  private readonly baseUrl: string
  requestCount = 0

  constructor (private readonly opts: NotionClientOptions) {
    const rps = opts.requestsPerSecond ?? DEFAULT_REQUESTS_PER_SECOND
    this.throttle = new Throttle(rps > 0 ? 1000 / rps : 0, opts.now, opts.sleep)
    this.baseUrl = (opts.baseUrl ?? NOTION_API_BASE).replace(/\/+$/, '')
  }

  async request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.opts.token}`,
      'Notion-Version': this.opts.notionVersion ?? NOTION_VERSION,
      Accept: 'application/json'
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }
    const res = await sendWithRetry<unknown>(async () => {
      await this.throttle.wait(this.opts.signal)
      this.requestCount++
      return await this.opts.transport({ method, url, headers, body, signal: this.opts.signal, responseType: 'json' })
    }, url, {
      maxRetries: this.opts.maxRetries,
      sleep: this.opts.sleep,
      random: this.opts.random,
      now: this.opts.now,
      signal: this.opts.signal,
      onRetry: this.opts.onRetry,
      onRetryAfter: ms => { this.throttle.pause(ms) }
    })
    if (res.status >= 200 && res.status < 300) {
      return res.data as T
    }
    const err = (res.data ?? {}) as Partial<NotionErrorBody>
    const message = typeof err.message === 'string' ? err.message : `HTTP ${res.status}`
    throw new NotionApiError(`${method} ${path} failed (${res.status}${err.code ? ` ${err.code}` : ''}): ${message}`, { status: res.status, code: err.code ?? '', method, path })
  }

  /** The user the token acts as; the cheapest way to check a token. */
  async retrieveMe (): Promise<NotionUser> {
    return await this.request<NotionUser>('GET', '/users/me')
  }

  async retrieveBlock (id: string): Promise<NotionBlock> {
    return await this.request<NotionBlock>('GET', `/blocks/${id}`)
  }

  async listBlockChildren (id: string, cursor?: string): Promise<NotionList<NotionBlock>> {
    const query = new URLSearchParams({ page_size: '100' })
    if (cursor) {
      query.set('start_cursor', cursor)
    }
    return await this.request<NotionList<NotionBlock>>('GET', `/blocks/${id}/children?${query.toString()}`)
  }

  async retrievePage (id: string): Promise<NotionPage> {
    return await this.request<NotionPage>('GET', `/pages/${id}`)
  }

  /**
   * A whole page (nested blocks included, up to about 20,000) as Notion-flavored Markdown in one request.
   * `id` can also be a block id from a previous response's `unknown_block_ids`.
   */
  async retrievePageMarkdown (id: string): Promise<NotionPageMarkdown> {
    return await this.request<NotionPageMarkdown>('GET', `/pages/${id}/markdown?markdown_version=v2`)
  }

  async retrieveDatabase (id: string): Promise<NotionDatabase> {
    return await this.request<NotionDatabase>('GET', `/databases/${id}`)
  }

  /** Rows are pages, except in wikis, where child databases come back as data sources. */
  async queryDataSource (id: string, cursor?: string): Promise<NotionList<NotionPage | NotionDataSource>> {
    const body: Record<string, unknown> = { page_size: 100 }
    if (cursor) {
      body.start_cursor = cursor
    }
    return await this.request<NotionList<NotionPage | NotionDataSource>>('POST', `/data_sources/${id}/query`, body)
  }

  async search (cursor?: string): Promise<NotionList<NotionPage | NotionDataSource>> {
    const body: Record<string, unknown> = {
      page_size: 100,
      sort: { direction: 'ascending', timestamp: 'last_edited_time' }
    }
    if (cursor) {
      body.start_cursor = cursor
    }
    return await this.request<NotionList<NotionPage | NotionDataSource>>('POST', '/search', body)
  }

  /** Updates a block in place; the block keeps its id and position. */
  async updateBlock (id: string, body: Record<string, unknown>): Promise<NotionBlock> {
    return await this.request<NotionBlock>('PATCH', `/blocks/${id}`, body)
  }

  /** Iterates every result of a cursor-paginated endpoint. */
  async * paginate<T>(fetchPage: (cursor?: string) => Promise<NotionList<T>>): AsyncGenerator<T> {
    let cursor: string | undefined
    do {
      const page = await fetchPage(cursor)
      for (const item of page.results) {
        yield item
      }
      cursor = page.has_more && page.next_cursor ? page.next_cursor : undefined
    } while (cursor)
  }
}
