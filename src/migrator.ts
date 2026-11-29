import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IPicGo } from 'picgo'
import type { NotionClient } from './notion/client'
import { type HttpTransport, isAbortError, throwIfAborted } from './notion/http'
import { compactId } from './notion/ids'
import { sendWithRetry } from './notion/client'
import { extractorFor, guessExtFromContentType, imageExtVerdict, invalidExternalUrlReason } from './media'
import type { MediaTarget, ScanResult } from './scanner'
import type { Journal, JournalStage } from './journal'
import { uploadFiles, withPathTransformer } from './upload'

export type ItemStatus = 'migrated' | 'skipped' | 'failed' | 'pending'

export interface ItemResult {
  blockId: string
  pageTitle: string
  pageUrl: string
  fileName: string
  status: ItemStatus
  url?: string
  reason?: string
  stage?: JournalStage
  /** True when the file was already uploaded by an earlier run and only the Notion update was redone. */
  resumed?: boolean
  warning?: string
}

export interface MigrateReport {
  runId: string
  startedAt: string
  finishedAt?: string
  dryRun: boolean
  aborted: boolean
  /** The confirmation was declined; nothing was changed. */
  cancelled?: boolean
  scanned: number
  planned: number
  migrated: number
  failed: number
  skipped: number
  pending: number
  warnings: string[]
  items: ItemResult[]
  reportPath?: string
}

export interface Progress {
  done: number
  total: number
  migrated: number
  failed: number
}

export interface PlanItem {
  target: MediaTarget
  /** Set when an earlier run uploaded this file but didn't update Notion. */
  uploadedUrl?: string
  warning?: string
}

export interface Plan {
  actionable: PlanItem[]
  skipped: ItemResult[]
}

export interface PlanOptions {
  include?: RegExp
  exclude?: RegExp
  limit?: number
}

const resultOf = (target: MediaTarget, status: ItemStatus, extra: Partial<ItemResult> = {}): ItemResult => ({
  blockId: target.blockId,
  pageTitle: target.page.title,
  pageUrl: target.page.url,
  fileName: target.fileName,
  status,
  ...extra
})

/**
 * Decides what to do with each scanned target: filter by name and extension, and use the journal
 * to skip finished blocks or reuse an uploaded URL.
 */
export const planMigration = (targets: MediaTarget[], journal: Journal, opts: PlanOptions = {}): Plan => {
  const actionable: PlanItem[] = []
  const skipped: ItemResult[] = []
  for (const target of targets) {
    if (opts.include && !opts.include.test(target.fileName)) {
      skipped.push(resultOf(target, 'skipped', { reason: 'not matched by include' }))
      continue
    }
    if (opts.exclude?.test(target.fileName)) {
      skipped.push(resultOf(target, 'skipped', { reason: 'matched by exclude' }))
      continue
    }
    const verdict = imageExtVerdict(target.ext)
    if (verdict === 'skip') {
      skipped.push(resultOf(target, 'skipped', { reason: `${target.ext} is not supported for external images` }))
      continue
    }
    const state = journal.get(target.blockId, target.fileKey)
    if (state.patched) {
      skipped.push(resultOf(target, 'skipped', { reason: 'already migrated (journal)' }))
      continue
    }
    actionable.push({
      target,
      uploadedUrl: state.uploadedUrl,
      warning: verdict === 'warn' ? `${target.ext || 'unknown extension'} is not in Notion's list of external image types` : undefined
    })
  }
  if (opts.limit !== undefined && opts.limit >= 0 && actionable.length > opts.limit) {
    actionable.length = opts.limit
  }
  return { actionable, skipped }
}

export const newRunId = (): string => {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`
}

export interface MigratorDeps {
  ctx: IPicGo
  client: NotionClient
  /** Used for downloads; they go to Notion's file storage, not the API, so no token and no API throttle. */
  transport: HttpTransport
  journal: Journal
  reportsDir: string
  tmpRoot?: string
  log?: { info: (msg: string) => void, warn: (msg: string) => void }
}

export interface MigrateOptions extends PlanOptions {
  dryRun?: boolean
  batchSize?: number
  signal?: AbortSignal
  runId?: string
  /** Asked once with the number of blocks to migrate; return false to cancel. */
  confirm?: (plan: Plan) => Promise<boolean>
  onProgress?: (progress: Progress) => void
}

interface BatchContext {
  runId: string
  tmpDir: string
  batchSize: number
  signal?: AbortSignal
  settle: (result: ItemResult) => void
}

const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Moves Notion-hosted images to the PicGo image host and points each block at the new URL.
 *
 * Per batch: refresh each block (its presigned URL expires after an hour), download to
 * `<tmp>/<runId>/<blockId><ext>`, upload the batch through `ctx.upload`, then PATCH each block.
 * Every step is journaled so an interrupted run can resume.
 */
export class Migrator {
  constructor (private readonly deps: MigratorDeps) {}

  async run (scan: ScanResult, opts: MigrateOptions = {}): Promise<MigrateReport> {
    const { journal } = this.deps
    const runId = opts.runId ?? newRunId()
    const plan = planMigration(scan.targets, journal, opts)
    const report: MigrateReport = {
      runId,
      startedAt: new Date().toISOString(),
      dryRun: opts.dryRun === true,
      aborted: false,
      scanned: scan.targets.length,
      planned: plan.actionable.length,
      migrated: 0,
      failed: 0,
      skipped: plan.skipped.length,
      pending: 0,
      warnings: [...scan.warnings],
      items: [...plan.skipped]
    }

    if (opts.dryRun) {
      for (const item of plan.actionable) {
        report.items.push(resultOf(item.target, 'pending', { warning: item.warning, url: item.uploadedUrl, resumed: item.uploadedUrl !== undefined }))
      }
      report.pending = plan.actionable.length
      return this.finish(report)
    }

    if (plan.actionable.length === 0) {
      return this.finish(report)
    }
    if (opts.confirm && !(await opts.confirm(plan))) {
      report.aborted = true
      report.cancelled = true
      report.pending = plan.actionable.length
      for (const item of plan.actionable) {
        report.items.push(resultOf(item.target, 'pending'))
      }
      return this.finish(report)
    }

    const tmpDir = path.join(this.deps.tmpRoot ?? path.join(os.tmpdir(), 'picgo-notion-migrator'), runId)
    const batchSize = Math.max(1, opts.batchSize ?? 5)
    const progress: Progress = { done: 0, total: plan.actionable.length, migrated: 0, failed: 0 }
    const settle = (result: ItemResult): void => {
      report.items.push(result)
      if (result.status === 'migrated') {
        report.migrated++
        progress.migrated++
      } else if (result.status === 'failed') {
        report.failed++
        progress.failed++
      } else if (result.status === 'skipped') {
        report.skipped++
      }
      progress.done++
      opts.onProgress?.({ ...progress })
    }

    try {
      await withPathTransformer(this.deps.ctx, async () => {
        for (let i = 0; i < plan.actionable.length; i += batchSize) {
          if (opts.signal?.aborted) {
            break
          }
          await this.runBatch(plan.actionable.slice(i, i + batchSize), { runId, tmpDir, batchSize, signal: opts.signal, settle })
        }
      })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }

    const settled = new Set(report.items.map(item => item.blockId))
    for (const item of plan.actionable) {
      if (!settled.has(item.target.blockId)) {
        report.items.push(resultOf(item.target, 'pending'))
        report.pending++
      }
    }
    report.aborted = opts.signal?.aborted === true
    return this.finish(report)
  }

  private finish (report: MigrateReport): MigrateReport {
    report.finishedAt = new Date().toISOString()
    try {
      fs.mkdirSync(this.deps.reportsDir, { recursive: true })
      const file = path.join(this.deps.reportsDir, `${report.dryRun ? 'dry-run' : 'migrate'}-${report.runId}.json`)
      fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)
      report.reportPath = file
    } catch (e) {
      this.deps.log?.warn(`Could not write report: ${(e as Error).message}`)
    }
    return report
  }

  private fail (item: PlanItem, runId: string, stage: JournalStage, error: string): ItemResult {
    this.deps.journal.append({ runId, blockId: item.target.blockId, fileKey: item.target.fileKey, event: 'failed', stage, error, pageId: item.target.page.id, fileName: item.target.fileName })
    return resultOf(item.target, 'failed', { stage, reason: error, warning: item.warning, url: item.uploadedUrl })
  }

  private async runBatch (batch: PlanItem[], run: BatchContext): Promise<void> {
    const { runId, tmpDir, batchSize, signal, settle } = run
    const { ctx, journal } = this.deps
    const ready: Array<{ item: PlanItem, url: string, resumed: boolean }> = []
    const toUpload: Array<{ item: PlanItem, filePath: string }> = []

    for (const item of batch) {
      if (signal?.aborted) {
        return
      }
      if (item.uploadedUrl) {
        ready.push({ item, url: item.uploadedUrl, resumed: true })
        continue
      }
      try {
        const prepared = await this.prepare(item, tmpDir, signal)
        if ('skip' in prepared) {
          settle(resultOf(item.target, 'skipped', { reason: prepared.skip }))
        } else if ('reuse' in prepared) {
          ready.push({ item, url: prepared.reuse, resumed: true })
        } else {
          toUpload.push({ item, filePath: prepared.filePath })
        }
      } catch (e) {
        if (isAbortError(e)) {
          return
        }
        const stage = (e as { stage?: JournalStage }).stage ?? 'download'
        settle(this.fail(item, runId, stage, (e as Error).message))
      }
    }

    if (toUpload.length > 0) {
      let outcomes
      try {
        outcomes = await uploadFiles(ctx, toUpload.map(({ item, filePath }) => ({ key: item.target.blockId, filePath })), { batchSize, signal })
      } finally {
        // Free disk space per batch; a large workspace would otherwise pile every image up in tmp.
        for (const { filePath } of toUpload) {
          fs.rmSync(filePath, { force: true })
        }
      }
      for (const { item } of toUpload) {
        const outcome = outcomes.get(item.target.blockId)
        if (outcome?.url) {
          journal.append({ runId, blockId: item.target.blockId, fileKey: item.target.fileKey, event: 'uploaded', url: outcome.url, pageId: item.target.page.id, fileName: item.target.fileName })
          ready.push({ item, url: outcome.url, resumed: false })
        } else {
          settle(this.fail(item, runId, 'upload', outcome?.error ?? 'upload failed'))
        }
      }
    }

    for (const { item, url, resumed } of ready) {
      if (signal?.aborted) {
        return
      }
      const invalid = invalidExternalUrlReason(url)
      if (invalid) {
        settle(this.fail({ ...item, uploadedUrl: url }, runId, 'patch', invalid))
        continue
      }
      try {
        const { storedUrl, captionAfter } = await this.patch(item.target, url)
        journal.append({ runId, blockId: item.target.blockId, fileKey: item.target.fileKey, event: 'patched', url, pageId: item.target.page.id, fileName: item.target.fileName })
        const captionBefore = item.target.captionText ?? ''
        const captionLost = captionBefore !== '' && captionAfter === '' ? `caption was dropped by the update, it was: ${captionBefore}` : undefined
        if (captionLost) {
          this.deps.log?.warn(`[notion-migrator] ${item.target.blockId} ${captionLost}`)
        }
        const warnings = [item.warning, storedUrl !== url ? `Notion stored the URL as ${storedUrl}` : undefined, captionLost].filter(Boolean)
        settle(resultOf(item.target, 'migrated', { url, resumed, warning: warnings.length > 0 ? warnings.join('; ') : undefined }))
      } catch (e) {
        if (isAbortError(e)) {
          return
        }
        settle(this.fail({ ...item, uploadedUrl: url }, runId, 'patch', (e as Error).message))
      }
    }
  }

  /**
   * Re-reads the block for a fresh download URL and downloads it. If the block changed since the
   * scan, either skips it or follows the new file.
   *
   * This costs one request per image on top of the PATCH, and it stays: the scan may be hours old on a large workspace,
   * and this read is what checks, right before the update, that the id really is an image block still holding the same
   * Notion-hosted file. Re-reading whole pages as Markdown instead would save little (images per page per batch are
   * few) and would widen the window in which an edit made in Notion gets overwritten.
   */
  private async prepare (item: PlanItem, tmpDir: string, signal?: AbortSignal): Promise<{ skip: string } | { reuse: string } | { filePath: string }> {
    const { client, transport, journal } = this.deps
    const target = item.target
    const extractor = extractorFor(target.blockType)
    if (!extractor) {
      return { skip: `unsupported block type ${target.blockType}` }
    }
    let block
    try {
      block = await client.retrieveBlock(target.blockId)
    } catch (e) {
      throw Object.assign(e as Error, { stage: 'refresh' })
    }
    if (block.in_trash === true || block.archived === true) {
      return { skip: 'block is in trash' }
    }
    const fresh = extractor.hostedFile(block)
    if (!fresh) {
      return { skip: 'no longer a Notion-hosted file' }
    }
    target.captionText = extractor.captionText(block)
    if (fresh.fileKey !== target.fileKey) {
      // The image was replaced after the scan; migrate the current one.
      target.fileKey = fresh.fileKey
      target.fileName = fresh.fileName
      target.ext = fresh.ext
      const state = journal.get(target.blockId, fresh.fileKey)
      if (state.patched) {
        return { skip: 'already migrated (journal)' }
      }
      if (state.uploadedUrl) {
        return { reuse: state.uploadedUrl }
      }
    }
    target.url = fresh.url
    target.expiryTime = fresh.expiryTime

    throwIfAborted(signal)
    const res = await sendWithRetry(async () => await transport<Buffer>({
      method: 'GET',
      url: fresh.url,
      responseType: 'buffer',
      signal,
      timeoutMs: DOWNLOAD_TIMEOUT_MS
    }), fresh.url, { signal, maxRetries: 3 })
    if (res.status < 200 || res.status >= 300) {
      throw Object.assign(new Error(`download failed: HTTP ${res.status}`), { stage: 'download' })
    }
    const data = res.data
    if (!Buffer.isBuffer(data) || data.length === 0) {
      throw Object.assign(new Error('download returned an empty file'), { stage: 'download' })
    }
    const ext = fresh.ext || guessExtFromContentType(res.headers['content-type']) || '.png'
    fs.mkdirSync(tmpDir, { recursive: true })
    const filePath = path.join(tmpDir, `${compactId(target.blockId)}${ext}`)
    fs.writeFileSync(filePath, data)
    return { filePath }
  }

  /** PATCHes the block and returns the external URL and caption Notion reports back. */
  private async patch (target: MediaTarget, url: string): Promise<{ storedUrl: string, captionAfter: string }> {
    const extractor = extractorFor(target.blockType)
    if (!extractor) {
      throw new Error(`unsupported block type ${target.blockType}`)
    }
    const updated = await this.deps.client.updateBlock(target.blockId, extractor.patchBody(url))
    const stored = extractor.externalUrl(updated)
    if (stored === undefined) {
      throw new Error(`Notion did not switch the block to an external URL (got ${JSON.stringify(updated?.[updated?.type] ?? null)})`)
    }
    return { storedUrl: stored, captionAfter: extractor.captionText(updated) }
  }
}
