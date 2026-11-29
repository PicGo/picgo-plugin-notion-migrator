import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Journal } from '../src/journal'
import { Migrator, type MigrateOptions } from '../src/migrator'
import { NotionClient } from '../src/notion/client'
import { Scanner } from '../src/scanner'
import { createFakeCtx, lifecycleLikeUpload, type FakeUpload } from './helpers/fakeCtx'
import { MockNotion, mockRichText } from './helpers/mockNotion'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-migrate-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

const setup = (upload: FakeUpload = lifecycleLikeUpload(() => false)) => {
  const mock = new MockNotion()
  const root = mock.addPage('Root')
  const blocks = [
    mock.addHostedImage(root, 'one.png', Buffer.from('ONE'), 'first caption'),
    mock.addHostedImage(root, 'two.jpg', Buffer.from('TWO')),
    mock.addHostedImage(root, 'three.gif', Buffer.from('THREE'))
  ]
  const ctx = createFakeCtx(upload, dir)
  const client = new NotionClient({ token: 'test-token', transport: mock.transport(), requestsPerSecond: 0, sleep: async () => {} })
  const run = async (opts: MigrateOptions = {}) => {
    const scan = await new Scanner(client).scan({ roots: [root] })
    const migrator = new Migrator({
      ctx,
      client,
      transport: mock.transport(),
      journal: new Journal(path.join(dir, 'journal.jsonl')),
      reportsDir: path.join(dir, 'reports'),
      tmpRoot: path.join(dir, 'tmp')
    })
    return await migrator.run(scan, opts)
  }
  return { mock, root, blocks, ctx, run }
}

const patches = (mock: MockNotion) => mock.requests.filter(r => r.method === 'PATCH')

describe('Migrator', () => {
  it('downloads with a fresh URL, uploads file paths, and PATCHes each block in place', async () => {
    const { mock, blocks, ctx, run } = setup()
    const report = await run({ batchSize: 2 })
    expect(report).toMatchObject({ planned: 3, migrated: 3, failed: 0, skipped: 0, pending: 0, aborted: false })
    // Uploaded as `<tmp>/<runId>/<blockId><ext>` with the path transformer, then restored.
    expect(ctx.uploadCalls.map(c => c.map(f => path.basename(f)))).toEqual([
      [`${blocks[0].id.replace(/-/g, '')}.png`, `${blocks[1].id.replace(/-/g, '')}.jpg`],
      [`${blocks[2].id.replace(/-/g, '')}.gif`]
    ])
    expect(ctx.transformerDuringUpload).toEqual(['path', 'path'])
    expect(ctx.getConfig('picBed.transformer')).toBe('base64')
    // Each block was re-read right before its download, and the downloaded URL is the refreshed one.
    for (const block of blocks) {
      const getIdx = mock.requests.findIndex(r => r.method === 'GET' && r.path === `/v1/blocks/${block.id}`)
      expect(getIdx).toBeGreaterThan(-1)
    }
    // PATCH body: image.external.url plus the caption re-sent in write shape; no `type`.
    const exts = ['.png', '.jpg', '.gif']
    const sentCaption = [{ type: 'text', text: { content: 'first caption' }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' } }]
    expect(patches(mock).map(p => p.body)).toStrictEqual(blocks.map((b, i) => ({ image: { external: { url: `https://img.example.com/${b.id.replace(/-/g, '')}${exts[i]}` }, ...(i === 0 ? { caption: sentCaption } : {}) } })))
    const first = mock.findBlock(blocks[0].id)!
    expect(first.image).toEqual({ type: 'external', external: { url: expect.stringMatching(/^https:\/\/img\.example\.com\/.+\.png$/) }, caption: [mockRichText('first caption')] })
    expect(mock.children.get([...mock.pages.keys()][0])!.map(b => b.id)).toEqual(blocks.map(b => b.id))
    // Temp files are cleaned up and a report is written.
    expect(fs.readdirSync(path.join(dir, 'tmp'), { withFileTypes: true }).length).toBe(0)
    expect(JSON.parse(fs.readFileSync(report.reportPath!, 'utf8')).migrated).toBe(3)
  })

  it('warns with the old text when the update drops a caption', async () => {
    const { mock, blocks, run } = setup()
    mock.inject.push(req => {
      if (req.method !== 'PATCH' || req.path !== `/v1/blocks/${blocks[0].id}`) {
        return undefined
      }
      const block = mock.findBlock(blocks[0].id)!
      block.image = { type: 'external', external: { url: req.body.image.external.url }, caption: [] }
      return { status: 200, headers: {}, data: structuredClone(block) }
    })
    const report = await run()
    expect(report.migrated).toBe(3)
    expect(report.items.find(i => i.blockId === blocks[0].id)?.warning).toContain('caption was dropped by the update, it was: first caption')
    expect(report.items.find(i => i.blockId === blocks[1].id)?.warning).toBeUndefined()
  })

  it('deletes each batch of downloads once it is uploaded', async () => {
    const seen: string[][] = []
    const { run } = setup(async (input, ctx) => {
      seen.push(fs.readdirSync(path.dirname(input[0])))
      return await lifecycleLikeUpload(() => false)(input, ctx)
    })
    const report = await run({ batchSize: 1 })
    expect(report.migrated).toBe(3)
    expect(seen.map(files => files.length)).toEqual([1, 1, 1])
  })

  it('resumes: a block uploaded but not patched only redoes the PATCH', async () => {
    const { mock, blocks, ctx, run } = setup()
    // First run: PATCH for block two fails with a non-retryable error.
    mock.inject.push(req => req.method === 'PATCH' && req.path === `/v1/blocks/${blocks[1].id}`
      ? { status: 400, headers: {}, data: { object: 'error', status: 400, code: 'validation_error', message: 'temporary test failure' } }
      : undefined)
    const first = await run()
    expect(first).toMatchObject({ migrated: 2, failed: 1 })
    expect(first.items.find(i => i.blockId === blocks[1].id)).toMatchObject({ status: 'failed', stage: 'patch', reason: expect.stringContaining('temporary test failure') })

    mock.inject.length = 0
    ctx.uploadCalls.length = 0
    const patchCountBefore = patches(mock).length
    const second = await run()
    // Only the failed block is still Notion-hosted, and it is not uploaded again.
    expect(second).toMatchObject({ scanned: 1, planned: 1, migrated: 1, failed: 0 })
    expect(second.items[0]).toMatchObject({ blockId: blocks[1].id, resumed: true })
    expect(ctx.uploadCalls).toEqual([])
    expect(patches(mock).length - patchCountBefore).toBe(1)
    expect(mock.findBlock(blocks[1].id)!.image!.type).toBe('external')

    const third = await run()
    expect(third).toMatchObject({ scanned: 0, planned: 0, migrated: 0 })
  })

  it('records upload failures without touching the block, and retries them next run', async () => {
    let failing = true
    const { mock, blocks, ctx, run } = setup(lifecycleLikeUpload(file => failing && file.includes(blocks[0].id.replace(/-/g, ''))))
    const first = await run()
    expect(first).toMatchObject({ migrated: 2, failed: 1 })
    expect(first.items.find(i => i.blockId === blocks[0].id)).toMatchObject({ stage: 'upload', reason: expect.stringContaining('host rejected') })
    expect(mock.findBlock(blocks[0].id)!.image!.type).toBe('file')
    failing = false
    ctx.uploadCalls.length = 0
    const second = await run()
    expect(second).toMatchObject({ migrated: 1, failed: 0 })
    expect(ctx.uploadCalls).toHaveLength(1)
  })

  it('dry run changes nothing', async () => {
    const { mock, ctx, run } = setup()
    const report = await run({ dryRun: true })
    expect(report).toMatchObject({ dryRun: true, pending: 3, migrated: 0 })
    expect(ctx.uploadCalls).toEqual([])
    expect(patches(mock)).toEqual([])
    expect(mock.requests.some(r => r.path.startsWith('/files/'))).toBe(false)
    expect(path.basename(report.reportPath!)).toMatch(/^dry-run-/)
  })

  it('honours limit and a declined confirmation', async () => {
    const { mock, run } = setup()
    const declined = await run({ confirm: async plan => { expect(plan.actionable).toHaveLength(3); return false } })
    expect(declined).toMatchObject({ aborted: true, cancelled: true, migrated: 0, pending: 3 })
    expect(patches(mock)).toEqual([])
    const limited = await run({ limit: 1 })
    expect(limited).toMatchObject({ planned: 1, migrated: 1 })
  })

  it('stops between images when aborted', async () => {
    const { run } = setup()
    const controller = new AbortController()
    const report = await run({ batchSize: 1, signal: controller.signal, onProgress: p => { if (p.done === 1) { controller.abort() } } })
    expect(report).toMatchObject({ aborted: true, migrated: 1, pending: 2 })
  })

  it('rejects URLs Notion cannot take', async () => {
    const { mock, run } = setup(async input => input.map(file => ({ origin: file, imgUrl: `https://img.example.com/${'x'.repeat(2001)}.png` })))
    const report = await run()
    expect(report.failed).toBe(3)
    expect(report.items[0].reason).toContain('2000')
    expect(patches(mock)).toEqual([])
  })

  it('skips a block that stopped being Notion-hosted after the scan', async () => {
    const { mock, blocks, root } = setup()
    const client = new NotionClient({ token: 'test-token', transport: mock.transport(), requestsPerSecond: 0 })
    const scan = await new Scanner(client).scan({ roots: [root] })
    mock.findBlock(blocks[0].id)!.image = { type: 'external', external: { url: 'https://elsewhere/x.png' } }
    const ctx = createFakeCtx(lifecycleLikeUpload(() => false), dir)
    const report = await new Migrator({ ctx, client, transport: mock.transport(), journal: new Journal(path.join(dir, 'j.jsonl')), reportsDir: dir, tmpRoot: path.join(dir, 'tmp') }).run(scan)
    expect(report).toMatchObject({ migrated: 2, skipped: 1 })
    expect(report.items.find(i => i.blockId === blocks[0].id)?.reason).toBe('no longer a Notion-hosted file')
  })
})
