import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Journal } from '../src/journal'
import { planMigration } from '../src/migrator'
import type { MediaTarget } from '../src/scanner'

let dir: string
let file: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-journal-'))
  file = path.join(dir, 'sub', 'journal.jsonl')
})
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

const target = (blockId: string, fileName = `${blockId}.png`, fileKey = `files/${blockId}/${fileName}`): MediaTarget => ({
  kind: 'image',
  blockId,
  blockType: 'image',
  page: { id: 'p', title: 'Page', url: 'https://www.notion.so/p' },
  url: `https://files/${fileKey}?sig`,
  fileKey,
  fileName,
  ext: path.extname(fileName)
})

describe('Journal', () => {
  it('folds events per block and file, survives reload and ignores a torn last line', () => {
    const j = new Journal(file)
    j.append({ runId: 'r1', blockId: 'a', fileKey: 'ka', event: 'uploaded', url: 'https://img/a.png' })
    j.append({ runId: 'r1', blockId: 'a', fileKey: 'ka', event: 'patched', url: 'https://img/a.png' })
    j.append({ runId: 'r1', blockId: 'b', fileKey: 'kb', event: 'uploaded', url: 'https://img/b.png' })
    j.append({ runId: 'r1', blockId: 'b', fileKey: 'kb', event: 'failed', stage: 'patch', error: 'HTTP 500' })
    j.append({ runId: 'r1', blockId: 'c', fileKey: 'kc', event: 'failed', stage: 'upload', error: 'host down' })
    fs.appendFileSync(file, '{"blockId":"d","fileKey":"kd","eve')

    const reloaded = new Journal(file)
    expect(reloaded.get('a', 'ka')).toMatchObject({ patched: true, uploadedUrl: 'https://img/a.png' })
    expect(reloaded.get('b', 'kb')).toMatchObject({ patched: false, uploadedUrl: 'https://img/b.png', lastError: 'HTTP 500' })
    expect(reloaded.get('c', 'kc')).toEqual({ patched: false, lastError: 'host down' })
    expect(reloaded.get('d', 'kd')).toEqual({ patched: false })
    // A different file in the same block is a new job.
    expect(reloaded.get('a', 'other')).toEqual({ patched: false })
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    expect(JSON.parse(lines[0])).toMatchObject({ runId: 'r1', blockId: 'a', event: 'uploaded', ts: expect.any(String) })
  })

  it('keeps entries appended after a torn last line', () => {
    const j = new Journal(file)
    j.append({ runId: 'r1', blockId: 'a', fileKey: 'ka', event: 'uploaded', url: 'https://img/a.png' })
    fs.appendFileSync(file, '{"blockId":"a","fileKey":"ka","eve')
    new Journal(file).append({ runId: 'r2', blockId: 'a', fileKey: 'ka', event: 'patched', url: 'https://img/a.png' })
    expect(new Journal(file).get('a', 'ka')).toMatchObject({ patched: true })
  })
})

describe('planMigration', () => {
  it('skips finished blocks, reuses uploaded URLs, filters names and extensions, and applies limit', () => {
    const j = new Journal(file)
    const done = target('done')
    const half = target('half')
    j.append({ runId: 'r', blockId: 'done', fileKey: done.fileKey, event: 'patched', url: 'https://img/done.png' })
    j.append({ runId: 'r', blockId: 'half', fileKey: half.fileKey, event: 'uploaded', url: 'https://img/half.png' })
    const targets = [done, half, target('fresh'), target('anim', 'anim.webp'), target('modern', 'modern.avif'), target('private', 'secret-plan.png'), target('later')]
    const plan = planMigration(targets, j, { exclude: /^secret/ })
    expect(plan.actionable.map(i => i.target.blockId)).toEqual(['half', 'fresh', 'anim', 'later'])
    expect(plan.actionable[0].uploadedUrl).toBe('https://img/half.png')
    expect(plan.actionable[1].uploadedUrl).toBeUndefined()
    expect(plan.actionable[2].warning).toContain('.webp')
    expect(Object.fromEntries(plan.skipped.map(s => [s.blockId, s.reason]))).toEqual({
      done: 'already migrated (journal)',
      modern: '.avif is not supported for external images',
      private: 'matched by exclude'
    })

    const limited = planMigration(targets, j, { include: /\.png$/, limit: 1 })
    expect(limited.actionable.map(i => i.target.blockId)).toEqual(['half'])
    expect(limited.skipped.find(s => s.blockId === 'anim')?.reason).toBe('not matched by include')
  })
})
