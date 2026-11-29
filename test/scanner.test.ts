import { describe, expect, it } from 'vitest'
import { NotionClient } from '../src/notion/client'
import { Scanner, type ScanMode } from '../src/scanner'
import { MockNotion } from './helpers/mockNotion'

const clientFor = (mock: MockNotion): NotionClient => new NotionClient({ token: 'test-token', transport: mock.transport(), requestsPerSecond: 0, sleep: async () => {} })

/**
 * Root
 * ├─ image a.png (hosted)
 * ├─ image (external)            → not a target
 * ├─ toggle
 * │   └─ column_list → column → image b.jpg (hosted)
 * ├─ synced_block (original) → image c.png
 * ├─ synced_block (copy of the original) → its children must not be read
 * ├─ child_page "Child" → image d.gif, and child_page "Grandchild" → image e.webp
 * ├─ child_database "DB" → rows R1 (image f.png), R2 (nothing)
 * └─ image in trash              → ignored
 */
const buildWorkspace = () => {
  const mock = new MockNotion()
  const root = mock.addPage('Root')
  const a = mock.addHostedImage(root, 'a.png')
  mock.addBlock(root, { type: 'image', image: { type: 'external', external: { url: 'https://example.com/x.png' } } })
  const toggle = mock.addBlock(root, { type: 'toggle' })
  const columns = mock.addBlock(toggle.id, { type: 'column_list' })
  const column = mock.addBlock(columns.id, { type: 'column' })
  const b = mock.addHostedImage(column.id, 'b.jpg')
  const original = mock.addBlock(root, { type: 'synced_block', synced_block: { synced_from: null } })
  const c = mock.addHostedImage(original.id, 'c.png')
  const copy = mock.addBlock(root, { type: 'synced_block', synced_block: { synced_from: { type: 'block_id', block_id: original.id } }, has_children: true })
  const child = mock.addChildPage(root, 'Child')
  const d = mock.addHostedImage(child, 'd.gif')
  const grandchild = mock.addChildPage(child, 'Grandchild')
  const e = mock.addHostedImage(grandchild, 'e.webp')
  const db = mock.addChildDatabase(root, 'DB', ['R1', 'R2'])
  const f = mock.addHostedImage(db.rowIds[0], 'f.png')
  mock.addBlock(root, { type: 'image', in_trash: true, image: { type: 'file', file: { url: 'https://files.mock/files/ws/t/trash.png?x=1' } } })
  return { mock, root, ids: { a, b, c, d, e, f, copy, original }, db, child, grandchild }
}

describe.each<ScanMode>(['markdown', 'blocks'])('Scanner (%s mode)', mode => {
  const scan = async (mock: MockNotion, opts: Parameters<Scanner['scan']>[0] = {}) => await new Scanner(clientFor(mock)).scan({ mode, ...opts })

  it('walks nested children, child pages and databases, skipping synced copies, external and trashed images', async () => {
    const { mock, root, ids } = buildWorkspace()
    const result = await scan(mock, { roots: [root] })
    expect(result.warnings).toEqual([])
    expect(result.targets.map(t => t.fileName)).toEqual(['a.png', 'b.jpg', 'c.png', 'd.gif', 'e.webp', 'f.png'])
    expect(result.stats.syncedCopiesSkipped).toBe(1)
    expect(result.stats.markdownFallbacks).toBe(0)
    expect(result.stats.externalSkipped).toBe(1)
    expect(result.stats.pages).toBe(5) // Root, Child, Grandchild, R1, R2
    expect(result.stats.databases).toBe(1)
    // The synced copy's children were never requested.
    expect(mock.requests.some(r => r.path.startsWith(`/v1/blocks/${ids.copy.id}/children`))).toBe(false)

    const byName = Object.fromEntries(result.targets.map(t => [t.fileName, t]))
    expect(byName['a.png'].page.title).toBe('Root')
    expect(byName['b.jpg'].page.title).toBe('Root')
    expect(byName['d.gif'].page.title).toBe('Child')
    expect(byName['e.webp'].page.title).toBe('Grandchild')
    expect(byName['f.png'].page.title).toBe('R1')
    expect(byName['a.png'].blockId).toBe(ids.a.id)
    expect(byName['a.png'].ext).toBe('.png')
    expect(byName['a.png'].fileKey).toMatch(/^files\.mock\/files\/ws\/.+\/a\.png$/)
    // Presigned like the block API returns it, without the notion_record fragment.
    expect(byName['a.png'].url).toMatch(/^https:\/\/files\.mock\/files\/ws\/.+\/a\.png\?X-Amz-Signature=sig\d+$/)
    expect(mock.requests.some(r => r.path.includes('/markdown'))).toBe(mode === 'markdown')
  })

  it('scans everything search returns, de-duplicating pages reached twice', async () => {
    const { mock } = buildWorkspace()
    const extra = mock.addPage('Loose page')
    mock.addHostedImage(extra, 'g.png')
    const result = await scan(mock)
    expect(result.targets.map(t => t.fileName).sort()).toEqual(['a.png', 'b.jpg', 'c.png', 'd.gif', 'e.webp', 'f.png', 'g.png'])
    // Every page is read once even though search also returns child pages and rows.
    const pattern = mode === 'markdown' ? /\/v1\/pages\/[\w-]+\/markdown$/ : /\/v1\/blocks\/[\w-]+\/children$/
    const listed = mock.requests.filter(r => pattern.test(r.path.split('?')[0]) && !r.path.includes('start_cursor'))
    expect(listed.length).toBe(mode === 'markdown' ? 6 : new Set(listed.map(r => r.path)).size)
    expect(new Set(listed.map(r => r.path)).size).toBe(listed.length)
  })

  it('accepts a database id as a root', async () => {
    const { mock, db } = buildWorkspace()
    const result = await scan(mock, { roots: [db.databaseId] })
    expect(result.targets.map(t => t.fileName)).toEqual(['f.png'])
    expect(result.warnings).toEqual([])
  })

  it('follows data sources that a wiki query returns next to its pages', async () => {
    const mock = new MockNotion()
    const root = mock.addPage('Root')
    const wiki = mock.addChildDatabase(root, 'Wiki', ['Article'])
    mock.addHostedImage(wiki.rowIds[0], 'article.png')
    const nestedSource = mock.addChildDatabase(root, 'Nested', ['Nested row'])
    mock.addHostedImage(nestedSource.rowIds[0], 'nested.png')
    // The nested database is only reachable through the wiki's query results.
    mock.children.set(root, mock.children.get(root)!.filter(b => b.id !== nestedSource.databaseId))
    mock.dataSources.get(wiki.dataSourceId)!.push(nestedSource.dataSourceId)
    const result = await scan(mock, { roots: [root] })
    expect(result.warnings).toEqual([])
    expect(result.targets.map(t => t.fileName)).toEqual(['article.png', 'nested.png'])
  })

  it('turns an inaccessible root into a warning and keeps going', async () => {
    const { mock, child } = buildWorkspace()
    const missing = '99999999-9999-4999-8999-999999999999'
    const warnings: string[] = []
    const result = await scan(mock, { roots: [missing, child], onWarning: w => warnings.push(w) })
    expect(result.targets.map(t => t.fileName)).toEqual(['d.gif', 'e.webp'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('object_not_found')
  })

  it('stops on a bad token instead of reporting an empty workspace', async () => {
    const { mock, root } = buildWorkspace()
    const client = new NotionClient({ token: 'wrong', transport: mock.transport(), requestsPerSecond: 0 })
    await expect(new Scanner(client).scan({ roots: [root] })).rejects.toThrow(/401/)
  })

  it('reports each target as it is found', async () => {
    const { mock, root } = buildWorkspace()
    const seen: string[] = []
    await scan(mock, { roots: [root], onTarget: t => { seen.push(t.fileName) } })
    expect(seen).toHaveLength(6)
  })
})

describe('Scanner (blocks mode)', () => {
  it('follows pagination (page size 2) on children', async () => {
    const mock = new MockNotion()
    mock.pageSize = 2
    const root = mock.addPage('Many')
    for (let i = 0; i < 7; i++) {
      mock.addHostedImage(root, `img${i}.png`)
    }
    const result = await new Scanner(clientFor(mock)).scan({ mode: 'blocks', roots: [root] })
    expect(result.targets).toHaveLength(7)
    const childCalls = mock.requests.filter(r => r.path.startsWith(`/v1/blocks/${root}/children`))
    expect(childCalls).toHaveLength(4)
    expect(childCalls[1].path).toContain('start_cursor=2')
  })
})

describe('Scanner (markdown mode)', () => {
  const markdownCalls = (mock: MockNotion): string[] => mock.requests.filter(r => r.path.includes('/markdown')).map(r => r.path.split('?')[0].replace(/^\/v1\/pages\/|\/markdown$/g, ''))
  const refuse = (mock: MockNotion, match: (id: string) => boolean, status = 400): void => {
    mock.inject.push(req => {
      const m = /^\/v1\/pages\/([\w-]+)\/markdown/.exec(req.path)
      return m && match(m[1]) ? { status, headers: { 'content-type': 'application/json' }, data: { object: 'error', status, code: status === 401 ? 'unauthorized' : 'validation_error', message: 'refused' } } : undefined
    })
  }

  it('reads each page with one request, without listing children or fetching child pages', async () => {
    const { mock, root, child } = buildWorkspace()
    const result = await new Scanner(clientFor(mock)).scan({ roots: [root] })
    expect(result.targets).toHaveLength(6)
    // The root page (title), one markdown per page, the database and one query page of rows.
    expect(mock.requests.map(r => `${r.method} ${r.path.split('?')[0]}`)).toEqual([
      `GET /v1/pages/${root}`,
      `GET /v1/pages/${root}/markdown`,
      `GET /v1/pages/${child}/markdown`,
      expect.stringMatching(/^GET \/v1\/pages\/[\w-]+\/markdown$/),
      expect.stringMatching(/^GET \/v1\/databases\//),
      expect.stringMatching(/^POST \/v1\/data_sources\/[\w-]+\/query$/),
      expect.stringMatching(/^GET \/v1\/pages\/[\w-]+\/markdown$/),
      expect.stringMatching(/^GET \/v1\/pages\/[\w-]+\/markdown$/)
    ])
    // Child page titles and URLs come from the <page> tags.
    const d = result.targets.find(t => t.fileName === 'd.gif')!
    expect(d.page).toEqual({ id: child, title: 'Child', url: `https://app.notion.com/p/${child.replace(/-/g, '')}` })
  })

  it('fetches truncated subtrees by id and attributes them to the page', async () => {
    const mock = new MockNotion()
    mock.markdownBlockLimit = 3
    const root = mock.addPage('Big')
    for (let i = 0; i < 5; i++) {
      mock.addHostedImage(root, `img${i}.png`)
    }
    const toggle = mock.addBlock(root, { type: 'toggle' })
    mock.addHostedImage(toggle.id, 'deep.png')
    const result = await new Scanner(clientFor(mock)).scan({ roots: [root] })
    expect(result.warnings).toEqual([])
    expect(result.targets.map(t => t.fileName)).toEqual(['img0.png', 'img1.png', 'img2.png', 'img3.png', 'img4.png', 'deep.png'])
    expect(result.targets.every(t => t.page.title === 'Big')).toBe(true)
    // One request for the page, then one per unknown top-level block (img3, img4, toggle).
    expect(markdownCalls(mock)).toHaveLength(4)
  })

  it('warns about unknown blocks it may not read and keeps going', async () => {
    const mock = new MockNotion()
    mock.markdownBlockLimit = 1
    const root = mock.addPage('Partly shared')
    mock.addHostedImage(root, 'visible.png')
    const hidden = mock.addHostedImage(root, 'hidden.png')
    mock.inject.push(req => req.path.startsWith(`/v1/pages/${hidden.id}/markdown`) ? { status: 404, headers: {}, data: { object: 'error', status: 404, code: 'object_not_found', message: 'nope' } } : undefined)
    const result = await new Scanner(clientFor(mock)).scan({ roots: [root] })
    expect(result.targets.map(t => t.fileName)).toEqual(['visible.png'])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain(hidden.id)
  })

  it('walks a page block by block when the markdown endpoint refuses it', async () => {
    const { mock, root, child } = buildWorkspace()
    refuse(mock, id => id === child)
    const result = await new Scanner(clientFor(mock)).scan({ roots: [root] })
    expect(result.targets.map(t => t.fileName)).toEqual(['a.png', 'b.jpg', 'c.png', 'd.gif', 'e.webp', 'f.png'])
    expect(result.stats.markdownFallbacks).toBe(1)
    expect(result.warnings).toEqual([expect.stringContaining('scanned block by block instead')])
    expect(mock.requests.some(r => r.path.startsWith(`/v1/blocks/${child}/children`))).toBe(true)
    // The grandchild, found by the block walk, is read as Markdown again.
    expect(mock.requests.some(r => r.path.startsWith(`/v1/blocks/${root}/children`))).toBe(false)
  })

  it('stops asking for Markdown when the endpoint refuses every page', async () => {
    const { mock } = buildWorkspace()
    refuse(mock, () => true, 403)
    const result = await new Scanner(clientFor(mock)).scan()
    expect(result.targets.map(t => t.fileName).sort()).toEqual(['a.png', 'b.jpg', 'c.png', 'd.gif', 'e.webp', 'f.png'])
    expect(markdownCalls(mock)).toHaveLength(3)
    expect(result.warnings.at(-1)).toContain('scanning the rest block by block')
  })

  it('does not fall back on a bad token', async () => {
    const { mock, root } = buildWorkspace()
    refuse(mock, () => true, 401)
    await expect(new Scanner(clientFor(mock)).scan({ roots: [root] })).rejects.toThrow(/401/)
  })

  it('reads a synced block once, from its original, whichever page comes first', async () => {
    const mock = new MockNotion()
    const a = mock.addPage('Has original')
    const original = mock.addBlock(a, { type: 'synced_block', synced_block: { synced_from: null } })
    const img = mock.addHostedImage(original.id, 'synced.png')
    const b = mock.addPage('Has copy')
    mock.addBlock(b, { type: 'synced_block', synced_block: { synced_from: { type: 'block_id', block_id: original.id } }, has_children: true })
    const result = await new Scanner(clientFor(mock)).scan({ roots: [b, a] })
    expect(result.targets.map(t => [t.blockId, t.page.title])).toEqual([[img.id, 'Has original']])
    expect(result.stats.syncedCopiesSkipped).toBe(1)
  })

  it('walks block types Markdown cannot show, ignores leaf ones and tags inside code', async () => {
    const mock = new MockNotion()
    const root = mock.addPage('Odd blocks')
    const template = mock.addBlock(root, { type: 'template' })
    mock.addHostedImage(template.id, 'in-template.png')
    const alias = mock.addBlock(root, { type: 'alias' })
    mock.addBlock(root, { type: 'code', code: { rich_text: [{ plain_text: `<image source="https://files.mock/x.png#notion_record=block.${template.id}.s" />` }] } })
    const result = await new Scanner(clientFor(mock)).scan({ roots: [root] })
    expect(result.targets.map(t => t.fileName)).toEqual(['in-template.png'])
    expect(mock.requests.some(r => r.path.startsWith(`/v1/blocks/${template.id}/children`))).toBe(true)
    expect(mock.requests.some(r => r.path.includes(alias.id))).toBe(false)
  })
})
