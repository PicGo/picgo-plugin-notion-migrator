import { NotionApiError, type NotionClient } from './notion/client'
import { NetworkError, isAbortError, throwIfAborted } from './notion/http'
import { notionPageUrl } from './notion/ids'
import type { NotionBlock, NotionPage, RichText } from './notion/types'
import { extractorFor, type HostedFile, type MediaKind } from './media'

export interface PageRef {
  id: string
  title: string
  url: string
}

export interface MediaTarget extends HostedFile {
  kind: MediaKind
  blockId: string
  blockType: string
  page: PageRef
  /** Filled by `scan --size`. */
  size?: number
  /** Caption text when scanned, to notice if an update drops it. */
  captionText?: string
  /** Caption from the block fetched right before the update; re-sent with the PATCH. */
  caption?: RichText[]
}

export interface ScanStats {
  pages: number
  databases: number
  blocks: number
  syncedCopiesSkipped: number
  externalSkipped: number
}

export interface ScanResult {
  targets: MediaTarget[]
  stats: ScanStats
  warnings: string[]
}

export interface ScanOptions {
  /** Page or database ids to start from. Empty means everything `search` returns. */
  roots?: string[]
  signal?: AbortSignal
  onPage?: (page: PageRef, stats: ScanStats) => void
  onTarget?: (target: MediaTarget) => void | Promise<void>
  onWarning?: (message: string) => void
}

const plainText = (rich: RichText[] | undefined): string => (rich ?? []).map(t => t.plain_text).join('')

const orUntitled = (title: string | undefined): string => (title?.trim() ? title : 'Untitled')

export const pageTitle = (page: NotionPage): string => {
  for (const prop of Object.values(page.properties ?? {})) {
    if (prop.type === 'title') {
      return orUntitled(plainText(prop.title))
    }
  }
  return 'Untitled'
}

const pageRefOf = (page: NotionPage): PageRef => ({
  id: page.id,
  title: pageTitle(page),
  url: page.url ?? notionPageUrl(page.id)
})

const isTrashed = (obj: { in_trash?: boolean, archived?: boolean }): boolean => obj.in_trash === true || obj.archived === true

/**
 * Walks pages block by block and collects Notion-hosted media.
 *
 * `GET /blocks/{id}/children` returns one level, so blocks with `has_children` are walked too
 * (toggles, columns, callouts, lists, tables, tabs...). `child_page` blocks are pages and
 * `child_database` blocks lead to data sources whose rows are pages. Synced block copies are skipped
 * because their content belongs to the original. Ids are de-duplicated, so a page reached through
 * search and through its parent is scanned once.
 */
export class Scanner {
  private readonly visitedPages = new Set<string>()
  private readonly visitedBlocks = new Set<string>()
  private readonly visitedDatabases = new Set<string>()
  private readonly visitedDataSources = new Set<string>()
  private readonly targets: MediaTarget[] = []
  private readonly warnings: string[] = []
  private readonly stats: ScanStats = { pages: 0, databases: 0, blocks: 0, syncedCopiesSkipped: 0, externalSkipped: 0 }
  private opts: ScanOptions = {}

  constructor (private readonly client: NotionClient) {}

  async scan (opts: ScanOptions = {}): Promise<ScanResult> {
    this.opts = opts
    const roots = opts.roots ?? []
    if (roots.length > 0) {
      for (const id of roots) {
        await this.scanRoot(id)
      }
    } else {
      await this.scanSearch()
    }
    return { targets: this.targets, stats: this.stats, warnings: this.warnings }
  }

  private warn (message: string): void {
    this.warnings.push(message)
    this.opts.onWarning?.(message)
  }

  /**
   * Runs one unit of work; API errors become warnings so one unreadable page doesn't stop the scan.
   * A bad token, a network outage and aborts still stop everything.
   */
  private async guard (what: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn()
    } catch (e) {
      if (isAbortError(e) || e instanceof NetworkError || (e instanceof NotionApiError && e.status === 401)) {
        throw e
      }
      this.warn(`${what}: ${(e as Error).message}`)
    }
  }

  private async scanSearch (): Promise<void> {
    await this.guard('search', async () => {
      for await (const item of this.client.paginate(async cursor => await this.client.search(cursor))) {
        throwIfAborted(this.opts.signal)
        if (item.object === 'page') {
          await this.scanPage(pageRefOf(item), item)
        } else if (item.object === 'data_source') {
          const { id } = item
          await this.guard(`data source ${id}`, async () => { await this.scanDataSource(id) })
        }
      }
    })
  }

  private async scanRoot (id: string): Promise<void> {
    const notFound = (e: unknown): boolean => e instanceof NotionApiError && (e.isNotFound || e.status === 400)
    await this.guard(`root ${id}`, async () => {
      let page: NotionPage
      try {
        page = await this.client.retrievePage(id)
      } catch (e) {
        if (!notFound(e)) {
          throw e
        }
        // A database URL looks the same as a page URL; fall back to the database endpoint.
        try {
          await this.scanDatabase(id)
        } catch (dbError) {
          if (notFound(dbError)) {
            throw e
          }
          throw dbError
        }
        return
      }
      await this.scanPage(pageRefOf(page), page)
    })
  }

  private async scanPage (ref: PageRef, page?: NotionPage): Promise<void> {
    if (this.visitedPages.has(ref.id) || (page && isTrashed(page))) {
      return
    }
    this.visitedPages.add(ref.id)
    this.stats.pages++
    this.opts.onPage?.(ref, this.stats)
    await this.guard(`page "${ref.title}" (${ref.url})`, async () => {
      await this.scanChildren(ref.id, ref)
    })
  }

  private async scanChildren (parentId: string, page: PageRef): Promise<void> {
    for await (const block of this.client.paginate(async cursor => await this.client.listBlockChildren(parentId, cursor))) {
      throwIfAborted(this.opts.signal)
      await this.visitBlock(block, page)
    }
  }

  private async visitBlock (block: NotionBlock, page: PageRef): Promise<void> {
    if (this.visitedBlocks.has(block.id) || isTrashed(block)) {
      return
    }
    this.visitedBlocks.add(block.id)
    this.stats.blocks++

    if (block.type === 'child_page') {
      await this.scanPage({ id: block.id, title: orUntitled(block.child_page?.title), url: notionPageUrl(block.id) })
      return
    }
    if (block.type === 'child_database') {
      await this.guard(`database "${block.child_database?.title ?? block.id}" in "${page.title}"`, async () => {
        await this.scanDatabase(block.id)
      })
      return
    }
    if (block.type === 'synced_block' && block.synced_block?.synced_from) {
      this.stats.syncedCopiesSkipped++
      return
    }

    const extractor = extractorFor(block.type)
    if (extractor) {
      const file = extractor.hostedFile(block)
      if (file) {
        const target: MediaTarget = { ...file, kind: extractor.kind, blockId: block.id, blockType: block.type, page, captionText: extractor.captionText(block), caption: extractor.caption(block) }
        this.targets.push(target)
        await this.opts.onTarget?.(target)
      } else {
        this.stats.externalSkipped++
      }
    }

    if (block.has_children) {
      await this.guard(`children of block ${block.id} in "${page.title}"`, async () => {
        await this.scanChildren(block.id, page)
      })
    }
  }

  private async scanDatabase (id: string): Promise<void> {
    if (this.visitedDatabases.has(id)) {
      return
    }
    const db = await this.client.retrieveDatabase(id)
    this.visitedDatabases.add(id)
    if (isTrashed(db)) {
      return
    }
    this.stats.databases++
    for (const ds of db.data_sources ?? []) {
      await this.guard(`data source ${ds.name ?? ds.id}`, async () => { await this.scanDataSource(ds.id) })
    }
  }

  private async scanDataSource (id: string): Promise<void> {
    if (this.visitedDataSources.has(id)) {
      return
    }
    this.visitedDataSources.add(id)
    for await (const row of this.client.paginate(async cursor => await this.client.queryDataSource(id, cursor))) {
      throwIfAborted(this.opts.signal)
      if (row.object === 'data_source') {
        // Wiki data sources list their child databases as data sources next to the pages.
        await this.guard(`data source ${row.id}`, async () => { await this.scanDataSource(row.id) })
      } else if (row.object === 'page') {
        await this.scanPage(pageRefOf(row), row)
      }
    }
  }
}
