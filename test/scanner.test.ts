import { describe, expect, it } from 'vitest'
import { NotionClient } from '../src/notion/client'
import { Scanner } from '../src/scanner'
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

describe('Scanner', () => {
  it('walks nested children, child pages and databases, skipping synced copies, external and trashed images', async () => {
    const { mock, root, ids } = buildWorkspace()
    const result = await new Scanner(clientFor(mock)).scan({ roots: [root] })
    expect(result.warnings).toEqual([])
    expect(result.targets.map(t => t.fileName)).toEqual(['a.png', 'b.jpg', 'c.png', 'd.gif', 'e.webp', 'f.png'])
    expect(result.stats.syncedCopiesSkipped).toBe(1)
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
  })

  it('follows pagination (page size 2) on children, search and data source queries', async () => {
    const mock = new MockNotion()
    mock.pageSize = 2
    const root = mock.addPage('Many')
    for (let i = 0; i < 7; i++) {
      mock.addHostedImage(root, `img${i}.png`)
    }
    const result = await new Scanner(clientFor(mock)).scan({ roots: [root] })
    expect(result.targets).toHaveLength(7)
    const childCalls = mock.requests.filter(r => r.path.startsWith(`/v1/blocks/${root}/children`))
    expect(childCalls).toHaveLength(4)
    expect(childCalls[1].path).toContain('start_cursor=2')
  })

  it('scans everything search returns, de-duplicating pages reached twice', async () => {
    const { mock } = buildWorkspace()
    const extra = mock.addPage('Loose page')
    mock.addHostedImage(extra, 'g.png')
    const result = await new Scanner(clientFor(mock)).scan()
    expect(result.targets.map(t => t.fileName).sort()).toEqual(['a.png', 'b.jpg', 'c.png', 'd.gif', 'e.webp', 'f.png', 'g.png'])
    // Every page's children are listed once even though search also returns child pages and rows.
    const listed = mock.requests.filter(r => /\/v1\/blocks\/[\w-]+\/children$/.test(r.path.split('?')[0]) && !r.path.includes('start_cursor'))
    const unique = new Set(listed.map(r => r.path))
    expect(listed.length).toBe(unique.size)
  })

  it('accepts a database id as a root', async () => {
    const { mock, db } = buildWorkspace()
    const result = await new Scanner(clientFor(mock)).scan({ roots: [db.databaseId] })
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
    const result = await new Scanner(clientFor(mock)).scan({ roots: [root] })
    expect(result.warnings).toEqual([])
    expect(result.targets.map(t => t.fileName)).toEqual(['article.png', 'nested.png'])
  })

  it('turns an inaccessible root into a warning and keeps going', async () => {
    const { mock, child } = buildWorkspace()
    const missing = '99999999-9999-4999-8999-999999999999'
    const warnings: string[] = []
    const result = await new Scanner(clientFor(mock)).scan({ roots: [missing, child], onWarning: w => warnings.push(w) })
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
    await new Scanner(clientFor(mock)).scan({ roots: [root], onTarget: t => { seen.push(t.fileName) } })
    expect(seen).toHaveLength(6)
  })
})
