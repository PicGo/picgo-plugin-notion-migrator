import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { HttpRequest, HttpResponse, HttpTransport } from '../../src/notion/http'
import type { NotionBlock, RichText } from '../../src/notion/types'

/**
 * An in-memory Notion workspace that answers the endpoints the plugin uses.
 * Usable as an HttpTransport (unit tests) or behind a real HTTP server (end-to-end tests).
 */

export interface MockPage {
  id: string
  title: string
  inTrash?: boolean
}

export interface MockDatabase {
  id: string
  title: string
  dataSources: string[]
}

export interface RecordedRequest {
  method: string
  path: string
  headers: Record<string, string | undefined>
  body?: any
}

type Injected = (req: RecordedRequest) => HttpResponse | undefined

let idCounter = 0
/** Deterministic dashed ids: 00000000-0000-4000-8000-<12 hex>. */
export const mockId = (): string => {
  idCounter++
  return `00000000-0000-4000-8000-${idCounter.toString(16).padStart(12, '0')}`
}

export class MockNotion {
  pages = new Map<string, MockPage>()
  databases = new Map<string, MockDatabase>()
  dataSources = new Map<string, string[]>()
  /** parent id (page or block) → child blocks in order */
  children = new Map<string, NotionBlock[]>()
  files = new Map<string, Buffer>()
  requests: RecordedRequest[] = []
  /** Results per page in paginated responses; small to exercise pagination. */
  pageSize = 2
  fileBase = 'https://files.mock'
  /** Workspace id, the last part of `#notion_record=block.<blockId>.<spaceId>`. */
  spaceId = 'aaaaaaaa-0000-4000-8000-000000000000'
  /** Blocks one markdown response renders before the rest become `<unknown>` and `truncated` is set (Notion: about 20,000). */
  markdownBlockLimit = Infinity
  /** What `GET /v1/users/me` returns: an internal integration's bot user, shaped like the live API. */
  botUser = {
    object: 'user',
    id: 'bbbbbbbb-0000-4000-8000-000000000000',
    name: 'Image migrator',
    avatar_url: null,
    type: 'bot',
    bot: {
      owner: { type: 'workspace', workspace: true },
      workspace_name: 'Acme Inc',
      workspace_id: this.spaceId,
      workspace_limits: { max_file_upload_size_in_bytes: 5368709120 }
    }
  }

  /** Return a response to short-circuit a request (rate limits, failures). */
  inject: Injected[] = []
  private urlCounter = 0

  addPage (title: string, opts: { id?: string, inTrash?: boolean } = {}): string {
    const id = opts.id ?? mockId()
    this.pages.set(id, { id, title, inTrash: opts.inTrash })
    this.children.set(id, this.children.get(id) ?? [])
    return id
  }

  addBlock (parentId: string, block: Partial<NotionBlock> & { type: string }): NotionBlock {
    const full: NotionBlock = {
      object: 'block',
      id: block.id ?? mockId(),
      has_children: false,
      in_trash: false,
      [block.type]: {},
      ...block
    }
    const list = this.children.get(parentId) ?? []
    list.push(full)
    this.children.set(parentId, list)
    const parent = this.findBlock(parentId)
    if (parent) {
      parent.has_children = true
    }
    return full
  }

  /** Adds a Notion-hosted image block and its bytes. */
  addHostedImage (parentId: string, name: string, bytes: Buffer = Buffer.from(`img:${name}:${Math.random()}`), caption = ''): NotionBlock {
    const fileId = mockId()
    const path = `/files/ws/${fileId}/${encodeURIComponent(name)}`
    this.files.set(path, bytes)
    return this.addBlock(parentId, {
      type: 'image',
      image: {
        type: 'file',
        file: { url: this.signedUrl(path), expiry_time: new Date(Date.now() + 3600_000).toISOString() },
        caption: caption ? [mockRichText(caption)] : []
      }
    })
  }

  addChildPage (parentId: string, title: string): string {
    const block = this.addBlock(parentId, { type: 'child_page', child_page: { title } })
    this.pages.set(block.id, { id: block.id, title })
    this.children.set(block.id, this.children.get(block.id) ?? [])
    return block.id
  }

  addChildDatabase (parentId: string, title: string, rows: string[]): { databaseId: string, dataSourceId: string, rowIds: string[] } {
    const block = this.addBlock(parentId, { type: 'child_database', child_database: { title } })
    const dataSourceId = mockId()
    this.databases.set(block.id, { id: block.id, title, dataSources: [dataSourceId] })
    const rowIds = rows.map(row => this.addPage(row))
    this.dataSources.set(dataSourceId, rowIds)
    return { databaseId: block.id, dataSourceId, rowIds }
  }

  findBlock (id: string): NotionBlock | undefined {
    for (const list of this.children.values()) {
      const found = list.find(b => b.id === id)
      if (found) {
        return found
      }
    }
    return undefined
  }

  /** Every call returns a different query string, like Notion's presigned URLs. */
  private signedUrl (path: string): string {
    this.urlCounter++
    return `${this.fileBase}${path}?X-Amz-Signature=sig${this.urlCounter}`
  }

  private refreshBlock (block: NotionBlock): NotionBlock {
    if (block.type === 'image' && block.image?.type === 'file' && block.image.file) {
      const path = new URL(block.image.file.url).pathname
      block.image.file.url = this.signedUrl(path)
    }
    return structuredClone(block)
  }

  private pageObject (id: string): any {
    const page = this.pages.get(id)
    if (!page) {
      return undefined
    }
    return {
      object: 'page',
      id,
      url: `https://www.notion.so/${page.title.replace(/\s+/g, '-')}-${id.replace(/-/g, '')}`,
      in_trash: page.inTrash === true,
      properties: { Name: { type: 'title', title: [{ plain_text: page.title }] } }
    }
  }

  /**
   * Notion-flavored Markdown as the live API renders it: nested blocks inline, hosted files with a `notion_record`
   * fragment, synced copies repeating the original's content, trashed blocks left out, and everything past
   * `markdownBlockLimit` as `<unknown>` tags listed in `unknown_block_ids`.
   */
  private pageMarkdown (rootId: string): { markdown: string, truncated: boolean, unknown_block_ids: string[] } {
    const state = { left: this.markdownBlockLimit, unknown: [] as string[] }
    const compact = (id: string): string => id.replace(/-/g, '')
    const blockUrl = (id: string): string => `https://app.notion.com/p/${compact(rootId)}#${compact(id)}`
    const text = (b: NotionBlock): string => ((b[b.type] as { rich_text?: RichText[] } | undefined)?.rich_text ?? []).map(t => t.plain_text).join('')
    const renderList = (list: NotionBlock[]): string => list.filter(b => b.in_trash !== true).map(render).join('\n\n')
    const kids = (b: NotionBlock): string => renderList(this.children.get(b.id) ?? [])
    const container = (tag: string, title: string, b: NotionBlock): string => `<${tag}>\n${title}${this.children.get(b.id)?.length ? `\n\n${kids(b)}` : ''}\n</${tag}>`
    const render = (b: NotionBlock): string => {
      if (state.left <= 0) {
        state.unknown.push(b.id)
        return `<unknown url="${blockUrl(b.id)}" alt="${b.type}" />`
      }
      state.left--
      switch (b.type) {
        case 'image': {
          const caption = (b.image?.caption ?? []).map(t => t.plain_text).join('').replace(/</g, '\\<')
          if (b.image?.type === 'external') {
            return `![${caption}](${b.image.external?.url ?? ''})`
          }
          const source = `${this.signedUrl(new URL(b.image?.file?.url ?? '').pathname)}#notion_record=block.${b.id}.${this.spaceId}`
          return caption ? `<image source="${source}">\n${caption}\n</image>` : `<image source="${source}" />`
        }
        case 'paragraph':
          return text(b) || '<p />'
        case 'code':
          return `\`\`\`\n${text(b)}\n\`\`\``
        case 'toggle':
        case 'callout':
          return container(b.type, text(b), b)
        case 'column_list':
          return `<columns>\n${kids(b)}\n</columns>`
        case 'column':
          return `<column>\n${kids(b)}\n</column>`
        case 'synced_block': {
          const from = b.synced_block?.synced_from?.block_id
          if (from) {
            return `<synced-block-reference url="${blockUrl(from)}">\n${renderList(this.children.get(from) ?? [])}\n</synced-block-reference>`
          }
          return `<synced-block url="${blockUrl(b.id)}">\n${kids(b)}\n</synced-block>`
        }
        case 'child_page':
          return `<page url="https://app.notion.com/p/${compact(b.id)}">\n${b.child_page?.title ?? ''}\n</page>`
        case 'child_database': {
          const ds = this.databases.get(b.id)?.dataSources[0]
          return `<database url="https://app.notion.com/p/${compact(b.id)}"${ds ? ` data-source-url="collection://${ds}"` : ''} inline="true">\n${b.child_database?.title ?? ''}\n</database>`
        }
        default:
          return `<unknown url="${blockUrl(b.id)}" alt="${b.type}" />`
      }
    }
    // A page renders its content; a block id (from `unknown_block_ids`) renders the subtree rooted at that block.
    const markdown = this.pages.has(rootId) ? renderList(this.children.get(rootId) ?? []) : render(this.findBlock(rootId)!)
    return { markdown, truncated: state.unknown.length > 0, unknown_block_ids: state.unknown }
  }

  private paginate<T>(items: T[], cursor: string | undefined): { object: 'list', results: T[], next_cursor: string | null, has_more: boolean } {
    const start = cursor ? Number(cursor) : 0
    const results = items.slice(start, start + this.pageSize)
    const next = start + this.pageSize
    return { object: 'list', results, next_cursor: next < items.length ? String(next) : null, has_more: next < items.length }
  }

  private json (status: number, data: unknown, headers: Record<string, string> = {}): HttpResponse {
    return { status, headers: { 'content-type': 'application/json', ...headers }, data }
  }

  private notFound (id: string): HttpResponse {
    return this.json(404, { object: 'error', status: 404, code: 'object_not_found', message: `Could not find object with ID: ${id}.` })
  }

  handle (req: RecordedRequest): HttpResponse {
    this.requests.push(req)
    for (const inject of this.inject) {
      const res = inject(req)
      if (res) {
        return res
      }
    }
    const [pathname, search = ''] = req.path.split('?')
    const query = new URLSearchParams(search)

    if (pathname.startsWith('/files/')) {
      const data = this.files.get(pathname)
      if (!data) {
        return { status: 404, headers: {}, data: Buffer.from('missing') }
      }
      if (req.headers.range === 'bytes=0-0') {
        return { status: 206, headers: { 'content-range': `bytes 0-0/${data.length}`, 'content-type': 'image/png' }, data: data.subarray(0, 1) }
      }
      return { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(data.length) }, data }
    }

    if (req.headers.authorization !== 'Bearer test-token') {
      return this.json(401, { object: 'error', status: 401, code: 'unauthorized', message: 'API token is invalid.' })
    }

    let m: RegExpExecArray | null
    if (req.method === 'GET' && pathname === '/v1/users/me') {
      return this.json(200, { ...structuredClone(this.botUser), request_id: 'mock-request' })
    }
    if (req.method === 'POST' && pathname === '/v1/search') {
      const all = [...this.pages.keys()].map(id => this.pageObject(id)).filter(p => !p.in_trash)
      return this.json(200, this.paginate(all, req.body?.start_cursor))
    }
    if ((m = /^\/v1\/pages\/([\w-]+)$/.exec(pathname)) && req.method === 'GET') {
      const page = this.pageObject(m[1])
      return page ? this.json(200, page) : this.notFound(m[1])
    }
    if ((m = /^\/v1\/pages\/([\w-]+)\/markdown$/.exec(pathname)) && req.method === 'GET') {
      if (query.get('markdown_version') !== 'v2') {
        return this.json(400, { object: 'error', status: 400, code: 'validation_error', message: 'expected markdown_version=v2' })
      }
      const id = m[1]
      if (this.databases.has(id)) {
        return this.json(400, { object: 'error', status: 400, code: 'validation_error', message: `Provided ID ${id} is a database, not a page. Use the retrieve database API instead.` })
      }
      if (!this.pages.has(id) && !this.findBlock(id)) {
        return this.notFound(id)
      }
      return this.json(200, { object: 'page_markdown', id, ...this.pageMarkdown(id) })
    }
    if ((m = /^\/v1\/databases\/([\w-]+)$/.exec(pathname)) && req.method === 'GET') {
      const db = this.databases.get(m[1])
      return db
        ? this.json(200, { object: 'database', id: db.id, title: [{ plain_text: db.title }], data_sources: db.dataSources.map(id => ({ id, name: db.title })) })
        : this.notFound(m[1])
    }
    if ((m = /^\/v1\/data_sources\/([\w-]+)\/query$/.exec(pathname)) && req.method === 'POST') {
      const rows = this.dataSources.get(m[1])
      // A row id that is itself a data source models a wiki's child database.
      const rowObject = (id: string): any => this.dataSources.has(id) ? { object: 'data_source', id, title: [] } : this.pageObject(id)
      return rows ? this.json(200, this.paginate(rows.map(rowObject), req.body?.start_cursor)) : this.notFound(m[1])
    }
    if ((m = /^\/v1\/blocks\/([\w-]+)\/children$/.exec(pathname)) && req.method === 'GET') {
      const list = this.children.get(m[1])
      if (!list) {
        return this.notFound(m[1])
      }
      return this.json(200, this.paginate(list.map(b => this.refreshBlock(b)), query.get('start_cursor') ?? undefined))
    }
    if ((m = /^\/v1\/blocks\/([\w-]+)$/.exec(pathname))) {
      const block = this.findBlock(m[1])
      if (!block) {
        return this.notFound(m[1])
      }
      if (req.method === 'GET') {
        return this.json(200, this.refreshBlock(block))
      }
      if (req.method === 'PATCH') {
        const url = req.body?.image?.external?.url
        if (block.type !== 'image' || typeof url !== 'string' || req.body?.image?.type !== undefined) {
          return this.json(400, { object: 'error', status: 400, code: 'validation_error', message: 'bad body' })
        }
        // Like the live API: a caption is replaced only when the body carries one.
        let caption: RichText[] = block.image?.caption ?? []
        if (Array.isArray(req.body.image.caption)) {
          try {
            caption = req.body.image.caption.map(toResponseRichText)
          } catch (e) {
            return this.json(400, { object: 'error', status: 400, code: 'validation_error', message: (e as Error).message })
          }
        }
        block.image = { type: 'external', external: { url }, caption }
        return this.json(200, structuredClone(block))
      }
    }
    return this.json(400, { object: 'error', status: 400, code: 'invalid_request_url', message: `Unhandled ${req.method} ${req.path}` })
  }

  /** The workspace as an HttpTransport, with no network involved. */
  transport (): HttpTransport {
    return async <T>(req: HttpRequest): Promise<HttpResponse<T>> => {
      const url = new URL(req.url)
      const headers: Record<string, string | undefined> = {}
      for (const [k, v] of Object.entries(req.headers ?? {})) {
        headers[k.toLowerCase()] = v
      }
      const res = this.handle({ method: req.method, path: `${url.pathname}${url.search}`, headers, body: req.body === undefined ? undefined : structuredClone(req.body) })
      return res as HttpResponse<T>
    }
  }

  /** Serves the workspace over HTTP on 127.0.0.1; returns the base URL. */
  async listen (): Promise<{ url: string, close: () => Promise<void> }> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: any
        try {
          body = raw ? JSON.parse(raw) : undefined
        } catch {
          body = raw
        }
        const headers: Record<string, string | undefined> = {}
        for (const [k, v] of Object.entries(req.headers)) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v
        }
        const out = this.handle({ method: req.method ?? 'GET', path: req.url ?? '/', headers, body })
        const payload = Buffer.isBuffer(out.data) ? out.data : Buffer.from(JSON.stringify(out.data))
        res.writeHead(out.status, Object.fromEntries(Object.entries(out.headers).filter(([, v]) => v !== undefined)) as Record<string, string>)
        res.end(payload)
      })
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    this.fileBase = url
    return {
      url,
      close: async () => { await new Promise<void>(resolve => { server.close(() => { resolve() }) }) }
    }
  }
}

const DEFAULT_ANNOTATIONS = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }

/** A text rich text item shaped like the API returns it. */
export const mockRichText = (content: string, link?: string): RichText => ({
  type: 'text',
  text: { content, link: link ? { url: link } : null },
  annotations: { ...DEFAULT_ANNOTATIONS },
  plain_text: content,
  href: link ?? null
})

/** Turns a written rich text item into the shape the API returns, rejecting shapes Notion would reject. */
const toResponseRichText = (item: any): RichText => {
  if (item.plain_text !== undefined || item.href !== undefined) {
    throw new Error('read-only rich text fields were sent')
  }
  if (item.type === 'text') {
    return { ...mockRichText(item.text.content, item.text.link?.url), annotations: { ...DEFAULT_ANNOTATIONS, ...item.annotations } }
  }
  return { ...item, plain_text: item.type === 'equation' ? item.equation.expression : '@mention', href: null }
}
