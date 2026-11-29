import { AbortError } from './http'

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>

export const sleep: SleepFn = async (ms, signal) => {
  if (signal?.aborted) {
    throw new AbortError()
  }
  if (ms <= 0) {
    return
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new AbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Spaces request starts at least `minIntervalMs` apart across every caller sharing this instance.
 * `pause` pushes the next slot out, so a 429 on one request holds back all of them.
 */
export class Throttle {
  private nextSlot = 0

  constructor (
    private readonly minIntervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly sleepFn: SleepFn = sleep
  ) {}

  async wait (signal?: AbortSignal): Promise<void> {
    const now = this.now()
    const slot = Math.max(now, this.nextSlot)
    this.nextSlot = slot + this.minIntervalMs
    await this.sleepFn(slot - now, signal)
  }

  pause (ms: number): void {
    this.nextSlot = Math.max(this.nextSlot, this.now() + ms)
  }
}

/** Notion documents 429 (rate limited) and 529 (overloaded) with Retry-After; 5xx are transient too. */
export const RETRYABLE_STATUS = new Set([409, 429, 500, 502, 503, 504, 529])

/**
 * Parses `Retry-After` as delta seconds or an HTTP date. Returns milliseconds, or undefined.
 */
export const parseRetryAfter = (value: string | undefined, now: number = Date.now()): number | undefined => {
  if (value === undefined || value.trim() === '') {
    return undefined
  }
  const seconds = Number(value)
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000)
  }
  const date = Date.parse(value)
  if (Number.isFinite(date)) {
    return Math.max(0, date - now)
  }
  return undefined
}

export interface BackoffOptions {
  baseMs?: number
  maxMs?: number
  random?: () => number
}

/** Exponential backoff with full jitter on top of half the step: attempt 0 → 0.5–1 × base. */
export const backoffDelay = (attempt: number, { baseMs = 1000, maxMs = 30000, random = Math.random }: BackoffOptions = {}): number => {
  const step = Math.min(maxMs, baseMs * 2 ** attempt)
  return Math.round(step / 2 + random() * step / 2)
}
