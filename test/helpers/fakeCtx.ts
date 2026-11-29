import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import type { IImgInfo, IPicGo } from 'picgo'

export type FakeUpload = (input: string[], ctx: FakeCtx) => Promise<IImgInfo[] | Error>

export interface FakeCtx extends IPicGo {
  uploadCalls: string[][]
  transformerDuringUpload: Array<string | undefined>
  config: Record<string, any>
}

/**
 * Just enough of IPicGo for the upload and migration code: flat dotted config, events, and an
 * `upload` that records its input and the transformer in effect.
 */
export const createFakeCtx = (upload: FakeUpload, baseDir: string, config: Record<string, any> = {}): FakeCtx => {
  const emitter = new EventEmitter()
  const store: Record<string, any> = { 'picBed.transformer': 'base64', ...config }
  const ctx = {
    baseDir,
    config: store,
    uploadCalls: [] as string[][],
    transformerDuringUpload: [] as Array<string | undefined>,
    VERSION: '3.2.0',
    log: { info: () => {}, warn: () => {}, error: () => {}, success: () => {}, debug: () => {} },
    getConfig: (key: string) => store[key],
    setConfig: (patch: Record<string, any>) => { Object.assign(store, patch) },
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    upload: async (input: string[]) => {
      ctx.uploadCalls.push([...input])
      ctx.transformerDuringUpload.push(store['picBed.transformer'])
      return await upload(input, ctx as unknown as FakeCtx)
    }
  }
  return ctx as unknown as FakeCtx
}

/**
 * Mimics PicGo's lifecycle with the `path` transformer and a built-in uploader: every input becomes an
 * item with `origin`, the uploader stops at the first failing file (later items get no imgUrl), and the
 * error is emitted as `failed` rather than thrown.
 */
export const lifecycleLikeUpload = (shouldFail: (file: string, attempt: number) => boolean, urlFor = (file: string) => `https://img.example.com/${path.basename(file)}`): FakeUpload => {
  const attempts = new Map<string, number>()
  return async (input, ctx) => {
    const output: IImgInfo[] = input.map(file => ({ fileName: path.basename(file), origin: file, buffer: fs.readFileSync(file) }))
    for (const item of output) {
      const n = (attempts.get(item.origin!) ?? 0) + 1
      attempts.set(item.origin!, n)
      if (shouldFail(item.origin!, n)) {
        ctx.emit('failed', new Error(`host rejected ${item.fileName}`))
        return output
      }
      item.imgUrl = urlFor(item.origin!)
    }
    return output.reverse()
  }
}
