import type { IImgInfo, IPicGo } from 'picgo'

export interface UploadJob {
  /** Caller's id for the job (the block id). */
  key: string
  /** Local file path passed to `ctx.upload`; PicGo echoes it back as `origin`. */
  filePath: string
}

export interface UploadOutcome {
  url?: string
  error?: string
}

type UploadFn = (input: string[]) => Promise<IImgInfo[] | Error>

const errorMessage = (e: unknown): string => {
  if (e instanceof Error) {
    return e.message
  }
  if (typeof e === 'string') {
    return e
  }
  const message = (e as { message?: unknown })?.message
  return typeof message === 'string' ? message : JSON.stringify(e)
}

/**
 * Lets `ctx.upload` read file paths during the run and restores the user's transformer afterwards.
 * Only the in-memory config changes, nothing is saved.
 */
export const withPathTransformer = async <T>(ctx: IPicGo, fn: () => Promise<T>): Promise<T> => {
  const original = ctx.getConfig<string | undefined>('picBed.transformer')
  ctx.setConfig({ 'picBed.transformer': 'path' })
  try {
    return await fn()
  } finally {
    ctx.setConfig({ 'picBed.transformer': original })
  }
}

/**
 * PicGo's lifecycle catches upload errors and only emits them as `failed`, so listen for the reason.
 */
const runUpload = async (ctx: IPicGo, upload: UploadFn, paths: string[]): Promise<{ output: IImgInfo[], error?: string }> => {
  let failure: string | undefined
  const onFailed = (e: unknown): void => { failure = errorMessage(e) }
  ctx.on('failed', onFailed)
  try {
    const result = await upload(paths)
    if (result instanceof Error) {
      return { output: [], error: result.message }
    }
    return { output: Array.isArray(result) ? result : [], error: failure }
  } catch (e) {
    return { output: [], error: errorMessage(e) }
  } finally {
    ctx.off('failed', onFailed)
  }
}

const urlOf = (item: IImgInfo): string | undefined => item.imgUrl ?? undefined

/**
 * Uploads files through `ctx.upload`, so the user's beforeUpload/afterUpload plugins run.
 *
 * Results are matched by `origin`, not by position: PicGo drops files that fail to transform, and
 * built-in uploaders stop at the first failure, leaving later items without `imgUrl`.
 * Whatever a batch didn't upload is retried one file at a time.
 *
 * Some beforeUpload plugins rebuild `ctx.output` and drop `origin`. A single-file upload with exactly one
 * output is still unambiguous, so it is accepted; once a batch comes back without any origin, the rest
 * goes one file at a time instead of uploading every image twice.
 */
export const uploadFiles = async (ctx: IPicGo, jobs: UploadJob[], opts: { batchSize?: number, signal?: AbortSignal } = {}): Promise<Map<string, UploadOutcome>> => {
  const upload: UploadFn = async input => await ctx.upload(input)
  let batchSize = Math.max(1, opts.batchSize ?? 5)
  const outcomes = new Map<string, UploadOutcome>()
  const byPath = new Map(jobs.map(job => [job.filePath, job]))

  const record = (output: IImgInfo[], sent: UploadJob[]): void => {
    let matched = false
    for (const item of output) {
      const job = item.origin ? byPath.get(item.origin) : undefined
      const url = urlOf(item)
      if (job && url) {
        outcomes.set(job.key, { url })
        matched = true
      }
    }
    if (matched) {
      return
    }
    const uploaded = output.filter(item => urlOf(item) !== undefined)
    if (uploaded.length > 0 && output.every(item => !item.origin)) {
      if (sent.length === 1 && output.length === 1) {
        outcomes.set(sent[0].key, { url: urlOf(output[0]) })
      } else {
        batchSize = 1
      }
    }
  }

  for (let i = 0; i < jobs.length;) {
    const batch = jobs.slice(i, i + batchSize)
    i += batch.length
    const { output, error } = await runUpload(ctx, upload, batch.map(job => job.filePath))
    record(output, batch)
    const missing = batch.filter(job => !outcomes.get(job.key)?.url)
    if (missing.length === 0 || batch.length === 1) {
      for (const job of missing) {
        outcomes.set(job.key, { error: error ?? 'upload returned no URL' })
      }
      continue
    }
    for (const job of missing) {
      if (opts.signal?.aborted) {
        outcomes.set(job.key, { error: 'aborted' })
        continue
      }
      const retry = await runUpload(ctx, upload, [job.filePath])
      record(retry.output, [job])
      if (!outcomes.get(job.key)?.url) {
        outcomes.set(job.key, { error: retry.error ?? error ?? 'upload returned no URL' })
      }
    }
  }
  return outcomes
}
