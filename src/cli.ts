import fs from 'node:fs'
import path from 'node:path'
import type { IPicGo } from 'picgo'
import { ConfigError, parseRootPages } from './config'
import { configCommand, configSetCommand, hasSetOptions, readTokenInput, type ConfigFlags, type SetFlags } from './configCommand'
import { T, type Translate } from './i18n'
import type { MigrateReport, Plan } from './migrator'
import { isAbortError } from './notion/http'
import { countByPage, createRunContext, currentUploader, isExpectedError, runMigrate, runScan } from './runner'
import { SCAN_MODES, type MediaTarget, type ScanMode, type ScanResult } from './scanner'
import { fetchFileSize, formatBytes } from './size'

interface ScanFlags {
  page?: string[]
  scanMode?: string
  json?: boolean
  out?: string
  size?: boolean
}

interface MigrateFlags {
  page?: string[]
  scanMode?: string
  dryRun?: boolean
  limit?: string
  yes?: boolean
  batchSize?: string
}

/** Minimal slice of commander's Command used here; PicGo-Core ships commander 8. */
interface CommandLike {
  command: (name: string) => CommandLike
  description: (text: string) => CommandLike
  option: (flags: string, description?: string) => CommandLike
  action: (fn: (...args: any[]) => unknown) => CommandLike
  on: (event: string, fn: () => void) => CommandLike
  outputHelp: (context?: { error?: boolean }) => void
  addHelpText: (position: 'after', text: string) => CommandLike
}

const parseRoots = ($T: Translate, pages: string[] | undefined): string[] | undefined => {
  if (!pages || pages.length === 0) {
    return undefined
  }
  return parseRootPages($T, pages)
}

const parsePositiveInt = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) {
    return undefined
  }
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) {
    throw new ConfigError(`--${name} must be a non-negative integer`)
  }
  return n
}

const parseScanMode = (value: string | undefined): ScanMode | undefined => {
  if (value === undefined) {
    return undefined
  }
  const mode = SCAN_MODES.find(m => m === value.trim().toLowerCase())
  if (!mode) {
    throw new ConfigError(`--scan-mode must be one of: ${SCAN_MODES.join(', ')}`)
  }
  return mode
}

const targetJson = (t: MediaTarget): Record<string, unknown> => ({
  pageId: t.page.id,
  pageTitle: t.page.title,
  pageUrl: t.page.url,
  blockId: t.blockId,
  kind: t.kind,
  fileName: t.fileName,
  ext: t.ext,
  size: t.size
})

const printScanText = (scan: ScanResult, withSize: boolean): void => {
  const byPage = new Map<string, MediaTarget[]>()
  for (const t of scan.targets) {
    byPage.set(t.page.id, [...(byPage.get(t.page.id) ?? []), t])
  }
  for (const targets of byPage.values()) {
    const page = targets[0].page
    console.log(`\n${page.title}  ${page.url}`)
    for (const t of targets) {
      console.log(`  ${t.blockId}  ${t.fileName}${withSize ? `  ${formatBytes(t.size)}` : ''}`)
    }
  }
}

const handleError = (ctx: IPicGo, e: unknown): void => {
  if (isAbortError(e)) {
    // Ctrl+C during the scan: nothing was changed.
    ctx.log.warn(T(ctx)('NOTION_MIGRATOR_STOPPED_TITLE'))
    process.exitCode = 130
    return
  }
  if (isExpectedError(e)) {
    ctx.log.error(e.message)
  } else {
    ctx.log.error(e)
  }
  process.exitCode = 1
}

/** Ctrl+C stops after the current image; a second Ctrl+C quits immediately. */
const withInterrupt = async <R>(ctx: IPicGo, $T: Translate, fn: (signal: AbortSignal) => Promise<R>): Promise<R> => {
  const controller = new AbortController()
  const onSigint = (): void => {
    if (controller.signal.aborted) {
      process.exit(130)
    }
    ctx.log.warn($T('NOTION_MIGRATOR_STOPPING'))
    controller.abort()
  }
  process.on('SIGINT', onSigint)
  try {
    return await fn(controller.signal)
  } finally {
    process.off('SIGINT', onSigint)
  }
}

const scanCommand = async (ctx: IPicGo, flags: ScanFlags): Promise<void> => {
  const $T = T(ctx)
  const quiet = flags.json === true
  const progress = (msg: string): void => {
    if (quiet) {
      process.stderr.write(`${msg}\n`)
    } else {
      ctx.log.info(msg)
    }
  }
  const warn = (msg: string): void => {
    if (quiet) {
      process.stderr.write(`warn: ${msg}\n`)
    } else {
      ctx.log.warn(msg)
    }
  }
  await withInterrupt(ctx, $T, async signal => {
    const rc = createRunContext(ctx, $T, signal, warn)
    const roots = parseRoots($T, flags.page)
    const scan = await runScan(rc, roots, {
      mode: parseScanMode(flags.scanMode),
      signal,
      onPage: (page, stats) => {
        if (stats.pages % 20 === 1) {
          progress(`[${stats.pages}] ${page.title}`)
        }
      },
      onWarning: warn,
      // Sizes are fetched as soon as a block is found, before its presigned URL expires.
      onTarget: flags.size ? async t => { t.size = await fetchFileSize(rc.transport, t.url, signal) } : undefined
    })
    const json = scan.targets.map(targetJson)
    if (flags.out) {
      const out = path.resolve(flags.out)
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, `${JSON.stringify(json, null, 2)}\n`)
      progress($T('NOTION_MIGRATOR_WROTE_FILE', { path: out }))
    }
    if (flags.json) {
      console.log(JSON.stringify(json, null, 2))
      return
    }
    printScanText(scan, flags.size === true)
    const total = scan.targets.reduce((sum, t) => sum + (t.size ?? 0), 0)
    console.log('')
    ctx.log.success($T('NOTION_MIGRATOR_SCAN_SUMMARY', {
      images: String(scan.targets.length),
      pages: String(countByPage(scan).length),
      scanned: String(scan.stats.pages)
    }) + (flags.size ? ` (${formatBytes(total)})` : ''))
    if (scan.warnings.length > 0) {
      ctx.log.warn($T('NOTION_MIGRATOR_SCAN_WARNINGS', { count: String(scan.warnings.length) }))
    }
  })
}

const printReport = (ctx: IPicGo, $T: Translate, report: MigrateReport): void => {
  if (report.cancelled) {
    ctx.log.warn($T('NOTION_MIGRATOR_CANCELLED'))
    return
  }
  const counts = {
    migrated: String(report.migrated),
    failed: String(report.failed),
    skipped: String(report.skipped),
    pending: String(report.pending)
  }
  const line = $T(report.dryRun ? 'NOTION_MIGRATOR_DRY_RUN_SUMMARY' : 'NOTION_MIGRATOR_DONE_BODY', counts)
  if (report.failed > 0) {
    ctx.log.warn(line)
    for (const item of report.items.filter(i => i.status === 'failed')) {
      ctx.log.warn(`  ${item.blockId} ${item.fileName} [${item.stage ?? ''}] ${item.reason ?? ''}`)
    }
  } else {
    ctx.log.success(line)
  }
  if (report.aborted && !report.dryRun) {
    ctx.log.warn($T('NOTION_MIGRATOR_STOPPED_TITLE'))
  }
  if (report.reportPath) {
    ctx.log.info($T('NOTION_MIGRATOR_REPORT_SAVED', { path: report.reportPath }))
  }
}

const migrateCommand = async (ctx: IPicGo, flags: MigrateFlags): Promise<void> => {
  const $T = T(ctx)
  await withInterrupt(ctx, $T, async signal => {
    const rc = createRunContext(ctx, $T, signal)
    const roots = parseRoots($T, flags.page)
    const limit = parsePositiveInt(flags.limit, 'limit')
    const batchSize = parsePositiveInt(flags.batchSize, 'batch-size')
    const scan = await runScan(rc, roots, {
      mode: parseScanMode(flags.scanMode),
      signal,
      onPage: (page, stats) => {
        if (stats.pages % 20 === 1) {
          ctx.log.info(`[${stats.pages}] ${page.title}`)
        }
      },
      onWarning: msg => { ctx.log.warn(msg) }
    })
    const uploader = currentUploader(ctx)
    const report = await runMigrate(rc, scan, {
      dryRun: flags.dryRun,
      limit,
      batchSize: batchSize && batchSize > 0 ? batchSize : undefined,
      signal,
      confirm: async (plan: Plan) => {
        const resumed = plan.actionable.filter(i => i.uploadedUrl).length
        ctx.log.info($T('NOTION_MIGRATOR_PLAN', {
          count: String(plan.actionable.length),
          resumed: String(resumed),
          skipped: String(plan.skipped.length)
        }))
        if (flags.yes) {
          return true
        }
        if (!process.stdin.isTTY) {
          ctx.log.warn($T('NOTION_MIGRATOR_NEED_YES'))
          // Nothing was migrated; a script must not read this as success.
          process.exitCode = 1
          return false
        }
        const answer = await ctx.cmd.inquirer.prompt<{ ok: boolean }>([{
          type: 'confirm',
          name: 'ok',
          message: $T('NOTION_MIGRATOR_CONFIRM_MESSAGE', { count: String(plan.actionable.length), uploader }),
          default: false
        }])
        return answer.ok
      },
      onProgress: p => {
        ctx.log.info(`[${p.done}/${p.total}] ${$T('NOTION_MIGRATOR_PROGRESS_BODY', { migrated: String(p.migrated), failed: String(p.failed) })}`)
      }
    })
    printReport(ctx, $T, report)
    if (report.dryRun) {
      for (const item of report.items.filter(i => i.status === 'pending')) {
        console.log(`  ${item.blockId}  ${item.fileName}  ${item.pageTitle}${item.resumed ? '  (uploaded, update only)' : ''}${item.warning ? `  ! ${item.warning}` : ''}`)
      }
    }
    if (report.failed > 0) {
      process.exitCode = 1
    } else if (report.aborted && !report.cancelled) {
      process.exitCode = 130
    }
  })
}

export const registerCli = (ctx: IPicGo): void => {
  ctx.cmd.register('notion', {
    handle (ctx: IPicGo) {
      const program = ctx.cmd.program as unknown as CommandLike
      const notion = program
        .command('notion')
        .description('move Notion-hosted images to your image host')
      notion
        .command('scan')
        .description('list Notion-hosted image blocks (read-only)')
        .option('-p, --page <idOrUrl...>', 'page or database URL/id to scan (default: config, then everything the token can see)')
        .option('--scan-mode <mode>', 'markdown (default, one request per page) or blocks (one request per block with children)')
        .option('--json', 'print JSON instead of text')
        .option('-o, --out <file>', 'write the result as JSON to a file')
        .option('--size', 'fetch each file size (one extra request per image)')
        .action(async (flags: ScanFlags) => {
          try {
            await scanCommand(ctx, flags)
          } catch (e) {
            handleError(ctx, e)
          }
        })
      notion
        .command('migrate')
        .description('upload Notion-hosted images through PicGo and switch the blocks to the new URLs')
        .option('-p, --page <idOrUrl...>', 'page or database URL/id to migrate (default: config, then everything the token can see)')
        .option('--scan-mode <mode>', 'markdown (default, one request per page) or blocks (one request per block with children)')
        .option('--dry-run', 'show what would be migrated without changing anything')
        .option('-n, --limit <n>', 'migrate at most n images')
        .option('-y, --yes', 'skip the confirmation')
        .option('--batch-size <n>', 'images per upload batch (default 5)')
        .action(async (flags: MigrateFlags) => {
          try {
            await migrateCommand(ctx, flags)
          } catch (e) {
            handleError(ctx, e)
          }
        })
        .on('--help', () => {
          console.log([
            '',
            'Examples:',
            '  $ picgo notion scan --page https://www.notion.so/My-Page-0123456789abcdef0123456789abcdef',
            '  $ picgo notion migrate --dry-run',
            '  $ picgo notion migrate --limit 5',
            '',
            `Progress is journaled in ${path.join(ctx.baseDir, 'notion-migrator', 'journal.jsonl')}; re-running resumes.`
          ].join('\n'))
        })
      const config = notion
        .command('config')
        .description('show the plugin config (the token is masked)')
        .option('--json', 'print one JSON object')
        .option('--check', 'check the token with one Notion API request (exit 1 if it fails)')
        .action(async (flags: ConfigFlags) => {
          try {
            await configCommand(ctx, flags)
          } catch (e) {
            handleError(ctx, e)
          }
        })
      config
        .command('set')
        .description('save config values without prompts; an empty value clears a key')
        .option('--token-file <path>', 'read the token from a file: NOTION_TOKEN=<token>, or only the token (recommended)')
        .option('--token-stdin', 'read the token from stdin (hidden prompt in a terminal)')
        .option('--token <token>', 'Notion token (visible in shell history, prefer --token-file)')
        .option('--pages <list>', 'page or database URLs/ids, separated by commas or spaces')
        .option('--include <regex>', 'only migrate file names matching this regular expression')
        .option('--exclude <regex>', 'skip file names matching this regular expression')
        .action(async (flags: SetFlags, cmd: CommandLike) => {
          if (!hasSetOptions(flags)) {
            cmd.outputHelp({ error: true })
            process.exitCode = 1
            return
          }
          try {
            await configSetCommand(ctx, flags, async () => await readTokenInput(ctx))
          } catch (e) {
            handleError(ctx, e)
          }
        })
        .addHelpText('after', [
          '',
          'Examples:',
          '  $ picgo notion config set --token-file ~/.picgo/notion.env   # file content: NOTION_TOKEN=ntn_xxx',
          '  $ pbpaste | picgo notion config set --token-stdin',
          '  $ picgo notion config set --pages "https://www.notion.so/My-Page-0123456789abcdef0123456789abcdef" --exclude "\\.gif$"',
          '  $ picgo notion config set --include ""',
          '  $ picgo notion config --check'
        ].join('\n'))
    }
  })
}
