import type { IPicGo } from 'picgo'
import { ConfigError, apiOverrides, getSettings, journalPath, reportsDir, type Settings } from './config'
import type { Translate } from './i18n'
import { Journal } from './journal'
import { Migrator, type MigrateOptions, type MigrateReport } from './migrator'
import { NotionApiError, NotionClient } from './notion/client'
import { NetworkError, createPicGoTransport, type HttpTransport } from './notion/http'
import { Scanner, type ScanOptions, type ScanResult } from './scanner'

export const MIN_CORE_VERSION = '3.0.0'

const parseVersion = (v: string): number[] => v.replace(/^v/, '').split(/[.-]/).slice(0, 3).map(n => parseInt(n, 10) || 0)

export const compareVersions = (a: string, b: string): number => {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) {
      return diff
    }
  }
  return 0
}

export class VersionError extends Error {}

/** Errors whose message is enough for the user; anything else is logged with its stack. */
export const isExpectedError = (e: unknown): e is Error =>
  e instanceof ConfigError || e instanceof VersionError || e instanceof NotionApiError || e instanceof NetworkError

/** `origin` on upload results and the `password` config type arrived in PicGo-Core 3.0.0. */
export const checkVersion = (ctx: IPicGo, $T: Translate): void => {
  const version = ctx.VERSION || '0.0.0'
  if (compareVersions(version, MIN_CORE_VERSION) < 0) {
    throw new VersionError($T('NOTION_MIGRATOR_VERSION_LOW', { version }))
  }
}

export const currentUploader = (ctx: IPicGo): string =>
  ctx.getConfig<string | undefined>('picBed.uploader') ?? ctx.getConfig<string | undefined>('picBed.current') ?? 'picgo-cloud'

export interface RunContext {
  ctx: IPicGo
  settings: Settings
  client: NotionClient
  transport: HttpTransport
}

/** `warn` defaults to ctx.log.warn; `scan --json` sends it to stderr to keep stdout clean. */
export const createRunContext = (ctx: IPicGo, $T: Translate, signal?: AbortSignal, warn: (msg: string) => void = msg => { ctx.log.warn(msg) }): RunContext => {
  checkVersion(ctx, $T)
  const settings = getSettings(ctx, $T)
  const transport = createPicGoTransport(ctx)
  const overrides = apiOverrides()
  const client = new NotionClient({
    token: settings.token,
    transport,
    signal,
    baseUrl: overrides.baseUrl,
    requestsPerSecond: overrides.requestsPerSecond,
    onRetry: info => {
      warn(`[notion-migrator] HTTP ${info.status || 'network error'}, retry ${info.attempt} in ${Math.round(info.delayMs / 100) / 10}s`)
    }
  })
  return { ctx, settings, client, transport }
}

export const runScan = async (rc: RunContext, roots: string[] | undefined, opts: Omit<ScanOptions, 'roots'> = {}): Promise<ScanResult> => {
  const scanner = new Scanner(rc.client)
  return await scanner.scan({ ...opts, roots: roots && roots.length > 0 ? roots : rc.settings.rootPages })
}

export const runMigrate = async (rc: RunContext, scan: ScanResult, opts: MigrateOptions = {}): Promise<MigrateReport> => {
  const migrator = new Migrator({
    ctx: rc.ctx,
    client: rc.client,
    transport: rc.transport,
    journal: new Journal(journalPath(rc.ctx)),
    reportsDir: reportsDir(rc.ctx),
    log: {
      info: msg => { rc.ctx.log.info(msg) },
      warn: msg => { rc.ctx.log.warn(msg) }
    }
  })
  return await migrator.run(scan, {
    include: rc.settings.include,
    exclude: rc.settings.exclude,
    ...opts
  })
}

/** Groups targets by page for summaries. */
export const countByPage = (scan: ScanResult): Array<{ title: string, url: string, count: number }> => {
  const map = new Map<string, { title: string, url: string, count: number }>()
  for (const t of scan.targets) {
    const entry = map.get(t.page.id) ?? { title: t.page.title, url: t.page.url, count: 0 }
    entry.count++
    map.set(t.page.id, entry)
  }
  return [...map.values()].sort((a, b) => b.count - a.count)
}
