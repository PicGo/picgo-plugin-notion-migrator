/**
 * End to end: the built plugin (dist/index.js, loaded with require like PicGo does) runs inside a real
 * PicGo-Core instance against a local mock Notion server. Uploads go through PicGo's real lifecycle
 * with a fake uploader, and HTTP goes through ctx.request.
 * Run `pnpm build` first (`pnpm test` does).
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { PicGo, type IPicGo } from 'picgo'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Journal } from '../src/journal'
import type { GuiApi } from '../src/gui'
import { MockNotion, mockRichText } from './helpers/mockNotion'

const require = createRequire(__filename)
const DIST = path.resolve(__dirname, '../dist/index.js')
const PLUGIN = 'picgo-plugin-notion-migrator'

const compact = (id: string): string => id.replace(/-/g, '')

let mock: MockNotion
let server: { url: string, close: () => Promise<void> }
let baseDir: string
let configPath: string
const uploads: Array<{ fileName: string, bytes: string }> = []
const failUploads = new Set<string>()
const savedEnv = { ...process.env }

/** One fresh PicGo per command, like separate `picgo` processes, so commander state never leaks. */
const createPicGo = (): PicGo => {
  const picgo = new PicGo(configPath)
  picgo.helper.uploader.register('fake', {
    handle: async (ctx: IPicGo) => {
      for (const item of ctx.output) {
        if (failUploads.has(item.fileName ?? '')) {
          throw new Error(`fake host rejected ${item.fileName}`)
        }
        uploads.push({ fileName: item.fileName ?? '', bytes: item.buffer?.toString('utf8') ?? '' })
        item.imgUrl = `https://img.example.com/${item.fileName}`
      }
      return ctx
    }
  })
  if (!fs.existsSync(DIST)) {
    throw new Error('dist/index.js is missing, run `pnpm build` first')
  }
  picgo.use(require(DIST), PLUGIN)
  return picgo
}

const cli = async (...args: string[]): Promise<{ picgo: PicGo, exitCode: number }> => {
  const picgo = createPicGo()
  picgo.registerCommands()
  process.exitCode = undefined
  await (picgo.cmd.program as any).parseAsync(args, { from: 'user' })
  const exitCode = process.exitCode ?? 0
  process.exitCode = undefined
  return { picgo, exitCode }
}

let root: string
let child: string
let loose: string
const blocks: Record<string, string> = {}

beforeAll(async () => {
  mock = new MockNotion()
  server = await mock.listen()
  mock.pageSize = 2

  root = mock.addPage('Travel notes')
  blocks.a = mock.addHostedImage(root, 'a.png', Buffer.from('bytes-a'), 'Beach').id
  blocks.b = mock.addHostedImage(root, 'b.jpg', Buffer.from('bytes-b')).id
  mock.addBlock(root, { type: 'image', image: { type: 'external', external: { url: 'https://example.com/already.png' } } })
  const toggle = mock.addBlock(root, { type: 'toggle' })
  blocks.c = mock.addHostedImage(toggle.id, 'c.png', Buffer.from('bytes-c')).id
  const original = mock.addBlock(root, { type: 'synced_block', synced_block: { synced_from: null } })
  blocks.d = mock.addHostedImage(original.id, 'd.png', Buffer.from('bytes-d')).id
  mock.addBlock(root, { type: 'synced_block', synced_block: { synced_from: { type: 'block_id', block_id: original.id } }, has_children: true })
  child = mock.addChildPage(root, 'Day 1')
  blocks.e = mock.addHostedImage(child, 'e.gif', Buffer.from('bytes-e')).id
  const db = mock.addChildDatabase(root, 'Places', ['Lisbon', 'Porto'])
  blocks.f = mock.addHostedImage(db.rowIds[1], 'f.png', Buffer.from('bytes-f')).id
  blocks.avif = mock.addHostedImage(root, 'new.avif', Buffer.from('bytes-avif')).id
  loose = mock.addPage('Loose page')
  blocks.g = mock.addHostedImage(loose, 'g.png', Buffer.from('bytes-g')).id

  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-e2e-'))
  configPath = path.join(baseDir, 'config.json')
  fs.writeFileSync(configPath, JSON.stringify({
    picBed: { uploader: 'fake', current: 'fake', transformer: 'base64' },
    settings: {},
    picgoPlugins: {},
    [PLUGIN]: { token: 'config-token-overridden-by-env', rootPages: '' }
  }, null, 2))

  process.env.NOTION_TOKEN = 'test-token'
  process.env.NOTION_MIGRATOR_API_URL = `${server.url}/v1`
  process.env.NOTION_MIGRATOR_RPS = '1000'
})

afterAll(async () => {
  await server.close()
  // PicGo writes its log file on a timer; let it finish before removing the folder.
  await new Promise(resolve => { setTimeout(resolve, 200) })
  fs.rmSync(baseDir, { recursive: true, force: true })
  process.env = savedEnv
})

afterEach(() => {
  vi.restoreAllMocks()
})

const rootUrl = (): string => `https://www.notion.so/acme/Travel-notes-${compact(root)}?pvs=4`
const imageType = (key: string): string | undefined => mock.findBlock(blocks[key])?.image?.type

describe('CLI', () => {
  it('scan --page --out --size lists Notion-hosted images under one page', async () => {
    const out = path.join(baseDir, 'scan.json')
    const { exitCode } = await cli('notion', 'scan', '--page', rootUrl(), '--out', out, '--size')
    expect(exitCode).toBe(0)
    const rows = JSON.parse(fs.readFileSync(out, 'utf8'))
    expect(rows.map((r: any) => r.fileName).sort()).toEqual(['a.png', 'b.jpg', 'c.png', 'd.png', 'e.gif', 'f.png', 'new.avif'])
    const a = rows.find((r: any) => r.fileName === 'a.png')
    expect(a).toMatchObject({ blockId: blocks.a, pageTitle: 'Travel notes', size: 'bytes-a'.length, kind: 'image' })
    expect(rows.find((r: any) => r.fileName === 'f.png').pageTitle).toBe('Porto')
    // Presigned URLs are private and short-lived; they are not written out.
    expect(fs.readFileSync(out, 'utf8')).not.toContain('X-Amz-Signature')
  })

  it('scan --scan-mode blocks finds the same images without the markdown endpoint', async () => {
    const before = mock.requests.length
    const markdownOut = path.join(baseDir, 'scan-markdown.json')
    const blocksOut = path.join(baseDir, 'scan-blocks.json')
    expect((await cli('notion', 'scan', '--page', rootUrl(), '--out', markdownOut)).exitCode).toBe(0)
    const markdownRequests = mock.requests.slice(before)
    expect(markdownRequests.some(r => r.path.includes('/children'))).toBe(false)

    const middle = mock.requests.length
    expect((await cli('notion', 'scan', '--page', rootUrl(), '--out', blocksOut, '--scan-mode', 'blocks')).exitCode).toBe(0)
    const blockRequests = mock.requests.slice(middle)
    expect(blockRequests.some(r => r.path.includes('/markdown'))).toBe(false)
    expect(blockRequests.length).toBeGreaterThan(markdownRequests.length)

    const rows = (file: string): unknown[] => JSON.parse(fs.readFileSync(file, 'utf8')).map((r: any) => [r.blockId, r.fileName, r.pageId, r.pageTitle])
    expect(rows(blocksOut)).toEqual(rows(markdownOut))

    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bad = await cli('notion', 'migrate', '--scan-mode', 'fast', '--dry-run')
    expect(bad.exitCode).toBe(1)
    error.mockRestore()
  })

  it('scan --json without pages covers everything search returns', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { exitCode } = await cli('notion', 'scan', '--json')
    expect(exitCode).toBe(0)
    const rows = JSON.parse(log.mock.calls.map(c => c.join(' ')).join('\n'))
    expect(rows).toHaveLength(8)
    expect(rows.some((r: any) => r.fileName === 'g.png')).toBe(true)
  })

  it('migrate --dry-run changes nothing', async () => {
    const { exitCode } = await cli('notion', 'migrate', '--page', rootUrl(), '--dry-run')
    expect(exitCode).toBe(0)
    expect(uploads).toEqual([])
    expect(mock.requests.filter(r => r.method === 'PATCH')).toEqual([])
    expect(imageType('a')).toBe('file')
  })

  it('migrate survives a 429, an upload failure and a PATCH failure, journaling what it did', async () => {
    failUploads.add(`${compact(blocks.c)}.png`)
    let rateLimited = false
    mock.inject.push(req => {
      if (req.method === 'PATCH' && !rateLimited) {
        rateLimited = true
        return { status: 429, headers: { 'retry-after': '0', 'content-type': 'application/json' }, data: { object: 'error', status: 429, code: 'rate_limited', message: 'slow down' } }
      }
      if (req.method === 'PATCH' && req.path === `/v1/blocks/${blocks.e}`) {
        return { status: 400, headers: { 'content-type': 'application/json' }, data: { object: 'error', status: 400, code: 'validation_error', message: 'injected failure' } }
      }
      return undefined
    })

    const { exitCode, picgo } = await cli('notion', 'migrate', '--page', rootUrl(), '--yes', '--batch-size', '2')
    expect(exitCode).toBe(1)
    expect(rateLimited).toBe(true)

    // Migrated in place, caption kept; failures left as Notion files; avif skipped.
    for (const key of ['a', 'b', 'd', 'f']) {
      expect(imageType(key)).toBe('external')
    }
    expect(mock.findBlock(blocks.a)?.image).toEqual({ type: 'external', external: { url: `https://img.example.com/${compact(blocks.a)}.png` }, caption: [mockRichText('Beach')] })
    expect(imageType('c')).toBe('file')
    expect(imageType('e')).toBe('file')
    expect(imageType('avif')).toBe('file')
    expect(imageType('g')).toBe('file')

    // The real lifecycle received the original bytes from the downloaded temp files.
    expect(uploads.find(u => u.fileName === `${compact(blocks.a)}.png`)?.bytes).toBe('bytes-a')
    expect(uploads.some(u => u.fileName.startsWith(compact(blocks.e)))).toBe(true)

    // The user's transformer is back, in memory and on disk.
    expect(picgo.getConfig('picBed.transformer')).toBe('base64')
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).picBed.transformer).toBe('base64')

    const journal = new Journal(path.join(baseDir, 'notion-migrator', 'journal.jsonl'))
    const fileKeyOf = (key: string): string => {
      const line = fs.readFileSync(path.join(baseDir, 'notion-migrator', 'journal.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(l => l.blockId === blocks[key])
      return line.fileKey
    }
    expect(journal.get(blocks.e, fileKeyOf('e'))).toMatchObject({ patched: false, uploadedUrl: `https://img.example.com/${compact(blocks.e)}.gif` })
    expect(journal.get(blocks.c, fileKeyOf('c'))).toEqual({ patched: false, lastError: `fake host rejected ${compact(blocks.c)}.png` })

    const reports = fs.readdirSync(path.join(baseDir, 'notion-migrator', 'reports')).filter(f => f.startsWith('migrate-'))
    expect(reports).toHaveLength(1)
    const report = JSON.parse(fs.readFileSync(path.join(baseDir, 'notion-migrator', 'reports', reports[0]), 'utf8'))
    expect(report).toMatchObject({ planned: 6, migrated: 4, failed: 2, skipped: 1 })
  })

  it('re-running resumes: re-uploads only the failed upload and only re-PATCHes the uploaded block', async () => {
    failUploads.clear()
    mock.inject.length = 0
    uploads.length = 0
    const { exitCode } = await cli('notion', 'migrate', '--page', rootUrl(), '--yes')
    expect(exitCode).toBe(0)
    expect(uploads.map(u => u.fileName)).toEqual([`${compact(blocks.c)}.png`])
    expect(imageType('c')).toBe('external')
    expect(imageType('e')).toBe('external')
    expect(mock.findBlock(blocks.e)?.image?.external?.url).toBe(`https://img.example.com/${compact(blocks.e)}.gif`)
    expect(imageType('avif')).toBe('file')
  })
})

describe('GUI menu', () => {
  const fakeGui = (answers: { messageBox?: number[], input?: string } = {}) => {
    const notifications: Array<{ title: string, body: string }> = []
    const boxes: Array<{ title?: string, message: string, detail?: string }> = []
    const queue = [...(answers.messageBox ?? [])]
    const guiApi: GuiApi = {
      showInputBox: async () => answers.input ?? '',
      showNotification: n => { notifications.push(n) },
      showMessageBox: async opts => { boxes.push(opts); return { result: queue.shift() ?? 0 } }
    }
    return { guiApi, notifications, boxes }
  }

  const menu = (picgo: IPicGo) => {
    const items = picgo.pluginLoader.getPlugin(PLUGIN)!.guiMenu!(picgo)
    return Object.fromEntries(items.map(i => [i.label, i.handle]))
  }

  it('has scan, migrate all, migrate a page and stop', () => {
    expect(Object.keys(menu(createPicGo()))).toEqual(['Scan', 'Migrate all', 'Migrate a page', 'Stop'])
  })

  it('scan shows a summary', async () => {
    const picgo = createPicGo()
    const { guiApi, boxes } = fakeGui()
    await menu(picgo).Scan(picgo, guiApi)
    expect(boxes).toHaveLength(1)
    // avif in Travel notes and g.png in Loose page are still Notion-hosted
    expect(boxes[0].message).toBe('2 Notion-hosted images on 2 pages, 5 pages scanned')
  })

  it('migrate a page asks about rename, confirms, migrates and notifies', async () => {
    const picgo = createPicGo()
    picgo.setConfig({ 'settings.rename': true })
    const cancelled = fakeGui({ input: `https://www.notion.so/Loose-page-${compact(loose)}`, messageBox: [1] })
    await menu(picgo)['Migrate a page'](picgo, cancelled.guiApi)
    expect(cancelled.boxes[0].message).toContain('Rename before upload')
    expect(imageType('g')).toBe('file')

    picgo.setConfig({ 'settings.rename': false })
    const { guiApi, boxes, notifications } = fakeGui({ input: `https://www.notion.so/Loose-page-${compact(loose)}`, messageBox: [0] })
    await menu(picgo)['Migrate a page'](picgo, guiApi)
    expect(boxes[0].message).toBe('Upload 1 images to fake and switch the Notion blocks to the new URLs?')
    expect(imageType('g')).toBe('external')
    expect(notifications.at(-1)).toEqual({ title: 'Migration finished', body: 'Migrated 1, failed 0, skipped 0' })
  })

  it('stopping during a scan says stopped, not failed', async () => {
    const picgo = createPicGo()
    const { guiApi, notifications, boxes } = fakeGui()
    const scanning = menu(picgo).Scan(picgo, guiApi)
    await menu(picgo).Stop(picgo, fakeGui().guiApi)
    await scanning
    expect(boxes).toEqual([])
    expect(notifications.at(-1)).toEqual({ title: 'Migration stopped', body: '' })
  })

  it('reports errors as notifications instead of throwing', async () => {
    const picgo = createPicGo()
    const { guiApi, notifications } = fakeGui({ input: 'not a page' })
    await menu(picgo)['Migrate a page'](picgo, guiApi)
    expect(notifications).toEqual([{ title: 'Notion migration failed', body: 'Not a Notion page URL or id: not a page' }])

    const stop = fakeGui()
    await menu(picgo).Stop(picgo, stop.guiApi)
    expect(stop.notifications).toEqual([{ title: 'Nothing is running', body: '' }])

    process.env.NOTION_TOKEN = 'bad-token'
    try {
      const bad = fakeGui()
      await menu(picgo).Scan(picgo, bad.guiApi)
      expect(bad.notifications.at(-1)?.title).toBe('Notion migration failed')
      expect(bad.notifications.at(-1)?.body).toContain('401')
    } finally {
      process.env.NOTION_TOKEN = 'test-token'
    }
  })
})
