import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { uploadFiles, withPathTransformer } from '../src/upload'
import { createFakeCtx, lifecycleLikeUpload, type FakeUpload } from './helpers/fakeCtx'

let dir: string
const files: string[] = []

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-upload-'))
  files.length = 0
  for (let i = 0; i < 7; i++) {
    const file = path.join(dir, `block${i}.png`)
    fs.writeFileSync(file, `bytes${i}`)
    files.push(file)
  }
})
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

const jobs = () => files.map((filePath, i) => ({ key: `k${i}`, filePath }))

describe('uploadFiles', () => {
  it('maps results by origin even when output order differs', async () => {
    const ctx = createFakeCtx(lifecycleLikeUpload(() => false), dir)
    const out = await uploadFiles(ctx, jobs(), { batchSize: 3 })
    expect(ctx.uploadCalls.map(c => c.length)).toEqual([3, 3, 1])
    for (let i = 0; i < 7; i++) {
      expect(out.get(`k${i}`)).toEqual({ url: `https://img.example.com/block${i}.png` })
    }
  })

  it('retries what a failed batch left behind one by one, and keeps the failure reason', async () => {
    // block1 fails once (then succeeds alone); block4 always fails.
    const ctx = createFakeCtx(lifecycleLikeUpload((file, attempt) => (file.endsWith('block1.png') && attempt === 1) || file.endsWith('block4.png')), dir)
    const out = await uploadFiles(ctx, jobs(), { batchSize: 3 })
    expect(out.get('k0')?.url).toBeDefined()
    expect(out.get('k1')?.url).toBe('https://img.example.com/block1.png')
    expect(out.get('k2')?.url).toBe('https://img.example.com/block2.png') // after the failure in its batch
    expect(out.get('k3')?.url).toBeDefined()
    expect(out.get('k4')).toEqual({ error: 'host rejected block4.png' })
    expect(out.get('k5')?.url).toBeDefined()
    expect(out.get('k6')?.url).toBeDefined()
    // batch 1: [0,1,2] → retry 1, 2 alone; batch 2: [3,4,5] → retry 4, 5 alone; batch 3: [6]
    expect(ctx.uploadCalls).toEqual([
      files.slice(0, 3), [files[1]], [files[2]],
      files.slice(3, 6), [files[4]], [files[5]],
      [files[6]]
    ])
  })

  it('handles uploads that throw or return an Error', async () => {
    let n = 0
    const ctx = createFakeCtx(async input => {
      n++
      if (n === 1) {
        throw new Error('boom')
      }
      if (input.length === 1 && input[0].endsWith('block1.png')) {
        return new Error('nope')
      }
      return input.map(file => ({ origin: file, imgUrl: `https://cdn/${path.basename(file)}` }))
    }, dir)
    const out = await uploadFiles(ctx, jobs().slice(0, 2), { batchSize: 2 })
    expect(out.get('k0')).toEqual({ url: 'https://cdn/block0.png' })
    expect(out.get('k1')).toEqual({ error: 'nope' })
  })

  it('ignores outputs whose origin is not one of ours or that lack imgUrl', async () => {
    const ctx = createFakeCtx(async input => [
      { origin: '/elsewhere.png', imgUrl: 'https://cdn/else.png' },
      { origin: input[0] },
      { imgUrl: 'https://cdn/no-origin.png' }
    ], dir)
    const out = await uploadFiles(ctx, jobs().slice(0, 1))
    expect(out.get('k0')).toEqual({ error: 'upload returned no URL' })
  })
})

describe('uploadFiles with a plugin that drops origin', () => {
  // Like a beforeUpload plugin that rebuilds ctx.output without `origin`.
  const dropOrigin = lifecycleLikeUpload(() => false)
  const stripped: FakeUpload = async (input, ctx) => {
    const output = await dropOrigin(input, ctx)
    return Array.isArray(output) ? output.map(({ origin: _origin, ...rest }) => rest) : output
  }

  it('accepts single-file results and switches the rest of the run to one file at a time', async () => {
    const ctx = createFakeCtx(stripped, dir)
    const out = await uploadFiles(ctx, jobs().slice(0, 5), { batchSize: 3 })
    for (let i = 0; i < 5; i++) {
      expect(out.get(`k${i}`)).toEqual({ url: `https://img.example.com/block${i}.png` })
    }
    // First batch can't be matched and is retried one by one; then every file goes alone, each once.
    expect(ctx.uploadCalls).toEqual([files.slice(0, 3), [files[0]], [files[1]], [files[2]], [files[3]], [files[4]]])
  })
})

describe('withPathTransformer', () => {
  it('switches to the path transformer and restores the original even on error', async () => {
    const ctx = createFakeCtx(async () => [], dir, { 'picBed.transformer': 'base64' })
    await expect(withPathTransformer(ctx, async () => {
      expect(ctx.getConfig('picBed.transformer')).toBe('path')
      throw new Error('fail')
    })).rejects.toThrow('fail')
    expect(ctx.getConfig('picBed.transformer')).toBe('base64')
  })
})
