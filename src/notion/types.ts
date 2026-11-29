/**
 * Minimal shapes of the Notion API objects this plugin reads. Only the fields we use are typed;
 * see https://developers.notion.com/reference for the full objects.
 */

export interface RichText {
  plain_text: string
  type?: 'text' | 'mention' | 'equation'
  text?: { content: string, link?: { url: string } | null }
  mention?: { type: string, [key: string]: unknown }
  equation?: { expression: string }
  annotations?: Record<string, unknown>
  href?: string | null
}

export interface NotionHostedFile {
  url: string
  expiry_time?: string
}

export interface NotionFileObject {
  type: 'file' | 'external' | 'file_upload'
  file?: NotionHostedFile
  external?: { url: string }
  file_upload?: { id: string }
  caption?: RichText[]
  name?: string
}

export interface NotionBlock {
  object: 'block'
  id: string
  type: string
  has_children: boolean
  in_trash?: boolean
  archived?: boolean
  image?: NotionFileObject
  child_page?: { title: string }
  child_database?: { title: string }
  synced_block?: { synced_from: { type: string, block_id: string } | null }
  [key: string]: unknown
}

export interface NotionPageProperty {
  type: string
  title?: RichText[]
}

export interface NotionPage {
  object: 'page'
  id: string
  url?: string
  in_trash?: boolean
  archived?: boolean
  properties?: Record<string, NotionPageProperty>
}

export interface NotionDataSourceRef {
  id: string
  name?: string
}

export interface NotionDatabase {
  object: 'database'
  id: string
  title?: RichText[]
  url?: string
  in_trash?: boolean
  data_sources?: NotionDataSourceRef[]
}

export interface NotionDataSource {
  object: 'data_source'
  id: string
  title?: RichText[]
  in_trash?: boolean
}

export interface NotionList<T> {
  object: 'list'
  results: T[]
  next_cursor: string | null
  has_more: boolean
}

/** `GET /pages/{id}/markdown`. The id can also be a block id from `unknown_block_ids`. */
export interface NotionPageMarkdown {
  object: 'page_markdown'
  id: string
  markdown: string
  /** True when the page hit the record limit (about 20,000 blocks) or holds blocks the token can't read. */
  truncated: boolean
  /** Blocks rendered as `<unknown>` because of truncation or permissions; each can be passed back as the page id. */
  unknown_block_ids: string[]
}

export interface NotionErrorBody {
  object: 'error'
  status: number
  code: string
  message: string
}

/** `GET /v1/users/me`: the bot behind an integration token, or the person behind a personal access token. */
export interface NotionUser {
  object: 'user'
  id: string
  type?: 'person' | 'bot'
  name?: string | null
  avatar_url?: string | null
  person?: { email?: string }
  bot?: {
    owner?: { type: 'workspace', workspace: true } | { type: 'user', user: NotionUser }
    workspace_name?: string | null
  }
}
