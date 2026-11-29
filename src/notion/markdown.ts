import { parseNotionId, toDashedId } from './ids'

/**
 * Reads what the scanner needs from Notion-flavored Markdown (`GET /pages/{id}/markdown?markdown_version=v2`).
 * See https://developers.notion.com/guides/data-apis/notion-flavored-markdown
 *
 * Shapes verified against the live API (Notion-Version 2026-03-11):
 * - Notion-hosted image: `<image source="<presigned url>#notion_record=block.<blockId>.<spaceId>">caption</image>` or self-closing. The fragment names the block, so no block request is needed to find it.
 * - External image: `![caption](url)` without a `notion_record` fragment.
 * - Child page: `<page url="https://app.notion.com/p/<id>">Title</page>`, title on its own line.
 * - Child or inline database: `<database url="https://app.notion.com/p/<id>" data-source-url="collection://<id>" inline="true">Title</database>`.
 * - Synced block copy: `<synced-block-reference url="...">` repeating the original's content, with the original's block ids.
 * - Blocks Markdown can't show: `<unknown url="https://app.notion.com/p/<pageId>#<blockId>" alt="<type>" />`. A link to page is `alt="alias"`.
 * - Columns, toggles, callouts, lists and tabs are inlined, so their images come with the page.
 */

export type MarkdownNode =
  | { kind: 'media', tag: string, url: string, blockId?: string }
  | { kind: 'page', id: string, title: string, url: string }
  | { kind: 'database', id: string, title: string, url: string, dataSourceId?: string }
  | { kind: 'unknown', id: string, alt: string }

export interface ParsedMarkdown {
  /** In document order. Nodes inside synced block copies are left out. */
  nodes: MarkdownNode[]
  syncedReferences: number
}

const NOTION_RECORD = /(?:^|[#&])notion_record=block\.([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})(?:[.&]|$)/i
const HEX32 = /^[0-9a-f]{32}$/i

/**
 * Splits a media URL into the download URL and the block id from its `#notion_record=block.<id>.<space>` fragment.
 * A URL without the fragment isn't a Notion-hosted file.
 */
export const splitNotionRecord = (raw: string): { url: string, blockId?: string } => {
  const hash = raw.indexOf('#')
  if (hash < 0) {
    return { url: raw }
  }
  const match = NOTION_RECORD.exec(raw.slice(hash + 1))
  return { url: raw.slice(0, hash), blockId: match ? toDashedId(match[1]) : undefined }
}

const decodeEntities = (value: string): string => value
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&')

const parseAttrs = (raw: string): Record<string, string> => {
  const attrs: Record<string, string> = {}
  for (const m of raw.matchAll(/([\w-]+)="([^"]*)"/g)) {
    attrs[m[1]] = decodeEntities(m[2])
  }
  return attrs
}

/** Plain text of a title written as inline Notion-flavored Markdown. */
const plainTitle = (raw: string): string => raw
  .replace(/<[^>]*>/g, '')
  .replace(/\\([\\`*_{}[\]()#+\-.!<>|~])/g, '$1')
  .replace(/\s+/g, ' ')
  .trim()

/** Blanks out fenced code blocks and inline code, keeping offsets, so literal tags in code are never read. */
const blankCode = (markdown: string): string => {
  const lines = markdown.split('\n')
  let fence: { char: string, length: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(`{3,}|~{3,})/.exec(lines[i])
    if (fence) {
      const closing = m?.[1].startsWith(fence.char) === true && m[1].length >= fence.length && lines[i].trim() === m[1]
      lines[i] = ' '.repeat(lines[i].length)
      if (closing) {
        fence = null
      }
    } else if (m) {
      fence = { char: m[1][0], length: m[1].length }
      lines[i] = ' '.repeat(lines[i].length)
    } else {
      lines[i] = lines[i].replace(/(`+)(?!`)(.*?[^`])\1(?!`)/g, s => ' '.repeat(s.length))
    }
  }
  return lines.join('\n')
}

/** The block id in an `<unknown>` URL's fragment, or the page id in its path. */
const unknownBlockId = (url: string): string | null => {
  const hash = url.indexOf('#')
  if (hash >= 0) {
    const fragment = url.slice(hash + 1).replace(/-/g, '')
    if (HEX32.test(fragment)) {
      return toDashedId(fragment)
    }
  }
  return parseNotionId(url)
}

// `<` escaped as `\<` is literal text. Attribute values never contain `>` unescaped.
const TAG = /(?<!\\)<(\/?)([a-z][a-z0-9-]*)((?:\s+[\w-]+="[^"]*")*)\s*(\/?)>/g
// An image block is its own paragraph; the last `](...)` on the line is its URL, earlier ones are links in the caption.
const MD_IMAGE = /^[ \t]*!\[.*\]\(\S+\)[ \t]*$/gm

const markdownImageUrl = (line: string): string => {
  const trimmed = line.trimEnd()
  return trimmed.slice(trimmed.lastIndexOf('](') + 2, -1)
}

export const parsePageMarkdown = (markdown: string): ParsedMarkdown => {
  const text = blankCode(markdown)
  const found: Array<{ at: number, node: MarkdownNode }> = []
  const skipped: Array<[number, number]> = []
  let syncedReferences = 0
  let skipFrom = -1
  let skipDepth = 0

  const titleAfter = (name: string, from: number, selfClosing: boolean): string => {
    if (selfClosing) {
      return ''
    }
    const end = text.indexOf(`</${name}>`, from)
    return plainTitle(markdown.slice(from, end < 0 ? undefined : end))
  }

  for (const m of text.matchAll(TAG)) {
    const [whole, closing, name, rawAttrs, selfClosing] = m
    const at = m.index
    const after = at + whole.length
    if (name === 'synced-block-reference') {
      if (closing) {
        skipDepth = Math.max(0, skipDepth - 1)
        if (skipDepth === 0 && skipFrom >= 0) {
          skipped.push([skipFrom, after])
          skipFrom = -1
        }
      } else {
        syncedReferences++
        if (!selfClosing) {
          if (skipDepth === 0) {
            skipFrom = at
          }
          skipDepth++
        }
      }
      continue
    }
    if (closing || skipDepth > 0) {
      continue
    }
    const attrs = parseAttrs(rawAttrs)
    if (attrs.source !== undefined) {
      found.push({ at, node: { kind: 'media', tag: name, ...splitNotionRecord(attrs.source) } })
    } else if ((name === 'page' || name === 'folder') && attrs.url) {
      const id = parseNotionId(attrs.url)
      if (id) {
        found.push({ at, node: { kind: 'page', id, title: titleAfter(name, after, selfClosing !== ''), url: attrs.url } })
      }
    } else if (name === 'database' && attrs.url) {
      const id = parseNotionId(attrs.url)
      if (id) {
        const ds = attrs['data-source-url']?.replace(/^collection:\/\//, '')
        found.push({ at, node: { kind: 'database', id, title: titleAfter(name, after, selfClosing !== ''), url: attrs.url, dataSourceId: ds ? parseNotionId(ds) ?? undefined : undefined } })
      }
    } else if (name === 'unknown' && attrs.url) {
      const id = unknownBlockId(attrs.url)
      if (id) {
        found.push({ at, node: { kind: 'unknown', id, alt: attrs.alt ?? '' } })
      }
    }
  }
  if (skipFrom >= 0) {
    skipped.push([skipFrom, text.length])
  }

  const isSkipped = (at: number): boolean => skipped.some(([from, to]) => at >= from && at < to)
  for (const m of text.matchAll(MD_IMAGE)) {
    if (!isSkipped(m.index)) {
      // Offsets match, so read the URL from the original text.
      found.push({ at: m.index, node: { kind: 'media', tag: 'image', ...splitNotionRecord(markdownImageUrl(markdown.slice(m.index, m.index + m[0].length))) } })
    }
  }

  found.sort((a, b) => a.at - b.at)
  return { nodes: found.map(f => f.node), syncedReferences }
}
