import { describe, expect, it } from 'vitest'
import { NotionApiError, NotionClient, sendWithRetry } from '../src/notion/client'
import { NetworkError, type HttpRequest, type HttpResponse } from '../src/notion/http'
import { Throttle, backoffDelay, parseRetryAfter } from '../src/notion/rateLimit'
import { buildImageExternalPatch } from '../src/media'

/** A fake clock whose sleep advances time instantly and records every wait. */
const fakeClock = () => {
  let now = 1_000_000
  const sleeps: number[] = []
  return {
    now: () => now,
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      now += Math.max(0, ms)
    }
  }
}

const res = (status: number, data: unknown = {}, headers: Record<string, string> = {}): HttpResponse => ({ status, headers, data })

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP dates', () => {
    expect(parseRetryAfter('3')).toBe(3000)
    expect(parseRetryAfter('0.5')).toBe(500)
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000)
    expect(parseRetryAfter(undefined)).toBeUndefined()
    expect(parseRetryAfter('soon')).toBeUndefined()
  })
})

describe('backoffDelay', () => {
  it('grows exponentially and is capped', () => {
    expect(backoffDelay(0, { random: () => 1 })).toBe(1000)
    expect(backoffDelay(0, { random: () => 0 })).toBe(500)
    expect(backoffDelay(3, { random: () => 1 })).toBe(8000)
    expect(backoffDelay(20, { random: () => 1 })).toBe(30000)
  })
})

describe('Throttle', () => {
  it('spaces calls by the minimum interval', async () => {
    const clock = fakeClock()
    const throttle = new Throttle(400, clock.now, clock.sleep)
    const starts: number[] = []
    for (let i = 0; i < 4; i++) {
      await throttle.wait()
      starts.push(clock.now())
    }
    expect(starts.map(s => s - starts[0])).toEqual([0, 400, 800, 1200])
  })

  it('pause holds back the next slot', async () => {
    const clock = fakeClock()
    const throttle = new Throttle(100, clock.now, clock.sleep)
    await throttle.wait()
    const t0 = clock.now()
    throttle.pause(5000)
    await throttle.wait()
    expect(clock.now() - t0).toBe(5000)
  })
})

describe('sendWithRetry', () => {
  it('waits for Retry-After on 429 and then succeeds', async () => {
    const clock = fakeClock()
    const responses = [res(429, {}, { 'retry-after': '2' }), res(529, {}, { 'retry-after': '1' }), res(200, { ok: true })]
    const pauses: number[] = []
    const out = await sendWithRetry(async () => responses.shift()!, 'u', { sleep: clock.sleep, random: () => 0, onRetryAfter: ms => pauses.push(ms) })
    expect(out.status).toBe(200)
    expect(clock.sleeps).toEqual([2000, 1000])
    expect(pauses).toEqual([2000, 1000])
  })

  it('uses backoff without Retry-After, retries network errors, and gives up after maxRetries', async () => {
    const clock = fakeClock()
    let calls = 0
    const out = await sendWithRetry(async () => {
      calls++
      if (calls === 1) {
        throw new NetworkError('ECONNRESET', 'u')
      }
      return res(503)
    }, 'u', { sleep: clock.sleep, random: () => 1, maxRetries: 3 })
    expect(out.status).toBe(503)
    expect(calls).toBe(4)
    expect(clock.sleeps).toEqual([1000, 2000, 4000])
  })

  it('does not retry other 4xx', async () => {
    let calls = 0
    const out = await sendWithRetry(async () => { calls++; return res(400) }, 'u', { sleep: async () => {} })
    expect(out.status).toBe(400)
    expect(calls).toBe(1)
  })

  it('rethrows non-network errors', async () => {
    await expect(sendWithRetry(async () => { throw new TypeError('bug') }, 'u')).rejects.toThrow('bug')
  })
})

describe('NotionClient', () => {
  const makeClient = (handler: (req: HttpRequest) => HttpResponse) => {
    const clock = fakeClock()
    const seen: HttpRequest[] = []
    const client = new NotionClient({
      token: 'secret',
      transport: async <T>(req: HttpRequest) => { seen.push(req); return handler(req) as HttpResponse<T> },
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0
    })
    return { client, seen, clock }
  }

  it('sends auth and version headers and the exact PATCH body for an external image', async () => {
    const { client, seen } = makeClient(() => res(200, { object: 'block', id: 'b', type: 'image', image: { type: 'external', external: { url: 'https://x/y.png' } } }))
    await client.updateBlock('b', buildImageExternalPatch('https://x/y.png'))
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('PATCH')
    expect(seen[0].url).toBe('https://api.notion.com/v1/blocks/b')
    expect(seen[0].headers).toMatchObject({ Authorization: 'Bearer secret', 'Notion-Version': '2026-03-11', 'Content-Type': 'application/json' })
    // No `type` key and no `caption`: the live API keeps the caption.
    expect(seen[0].body).toStrictEqual({ image: { external: { url: 'https://x/y.png' } } })
  })

  it('throttles at ~2.5 req/s by default and pauses everyone after a 429', async () => {
    let calls = 0
    const { client, clock } = makeClient(() => {
      calls++
      return calls === 2 ? res(429, {}, { 'retry-after': '3' }) : res(200, { object: 'block' })
    })
    const t0 = clock.now()
    await client.retrieveBlock('a')
    await client.retrieveBlock('b')
    await client.retrieveBlock('c')
    // a at 0, b at 400 → 429 (Retry-After 3s), b retried at 3400, c 400 later
    expect(calls).toBe(4)
    expect(clock.now() - t0).toBe(3800)
  })

  it('turns error bodies into NotionApiError', async () => {
    const { client } = makeClient(() => res(404, { object: 'error', status: 404, code: 'object_not_found', message: 'Could not find block' }))
    const err = await client.retrieveBlock('x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NotionApiError)
    expect((err as NotionApiError).isNotFound).toBe(true)
    expect((err as NotionApiError).message).toContain('Could not find block')
  })

  it('paginates with start_cursor', async () => {
    const { client, seen } = makeClient(req => {
      const cursor = new URL(req.url).searchParams.get('start_cursor')
      return cursor
        ? res(200, { object: 'list', results: [3], next_cursor: null, has_more: false })
        : res(200, { object: 'list', results: [1, 2], next_cursor: 'c2', has_more: true })
    })
    const items: number[] = []
    for await (const item of client.paginate<number>(async cursor => await client.listBlockChildren('p', cursor) as any)) {
      items.push(item)
    }
    expect(items).toEqual([1, 2, 3])
    expect(seen[1].url).toContain('start_cursor=c2')
  })
})
