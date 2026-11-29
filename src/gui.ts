import type { IGuiMenuItem, IPicGo } from 'picgo'
import { ConfigError } from './config'
import { T, type Translate } from './i18n'
import type { MigrateReport, Plan } from './migrator'
import { isAbortError } from './notion/http'
import { parseNotionId } from './notion/ids'
import { countByPage, createRunContext, currentUploader, isExpectedError, runMigrate, runScan } from './runner'

/** The parts of PicGo's guiApi this plugin uses. */
export interface GuiApi {
  showInputBox: (options?: { title?: string, placeholder?: string }) => Promise<string>
  showNotification: (options: { title: string, body: string }) => void
  showMessageBox: (options: { title?: string, message: string, detail?: string, type?: string, buttons?: string[] }) => Promise<{ result: number, checkboxChecked?: boolean }>
}

/**
 * The GUI has no progress or cancel API, so the current run lives here and the Stop menu aborts it.
 * PicGo doesn't await or catch menu handlers, so every handler catches its own errors.
 */
let current: AbortController | null = null

export const isRunning = (): boolean => current !== null

const notify = (guiApi: GuiApi, title: string, body = ''): void => {
  guiApi.showNotification({ title, body })
}

const reportError = (ctx: IPicGo, guiApi: GuiApi, $T: Translate, e: unknown): void => {
  if (isExpectedError(e)) {
    ctx.log.error(e.message)
  } else {
    ctx.log.error(e)
  }
  notify(guiApi, $T('NOTION_MIGRATOR_ERROR_TITLE'), (e as Error)?.message ?? String(e))
}

const guarded = (ctx: IPicGo, fn: (guiApi: GuiApi, $T: Translate) => Promise<void>) => async (_ctx: IPicGo, guiApi: GuiApi): Promise<void> => {
  const $T = T(ctx)
  try {
    await fn(guiApi, $T)
  } catch (e) {
    reportError(ctx, guiApi, $T, e)
  }
}

/** Runs one exclusive job with a fresh AbortController. */
const exclusive = async (guiApi: GuiApi, $T: Translate, fn: (signal: AbortSignal) => Promise<void>): Promise<void> => {
  if (current) {
    notify(guiApi, $T('NOTION_MIGRATOR_BUSY'))
    return
  }
  const controller = new AbortController()
  current = controller
  try {
    await fn(controller.signal)
  } catch (e) {
    if (!isAbortError(e)) {
      throw e
    }
    // Stopped during the scan: nothing was changed.
    notify(guiApi, $T('NOTION_MIGRATOR_STOPPED_TITLE'))
  } finally {
    current = null
  }
}

const confirm = async (guiApi: GuiApi, $T: Translate, { message, detail, ok }: { message: string, detail?: string, ok: string }): Promise<boolean> => {
  const { result } = await guiApi.showMessageBox({
    title: $T('NOTION_MIGRATOR_CONFIRM_TITLE'),
    message,
    detail,
    type: 'question',
    buttons: [ok, $T('NOTION_MIGRATOR_BUTTON_CANCEL')]
  })
  return result === 0
}

/** Notifies when progress crosses each 10% step, so large runs don't flood the system tray. */
export const progressNotifier = (onStep: (done: number, total: number) => void): ((done: number, total: number) => void) => {
  let lastStep = 0
  return (done, total) => {
    if (total <= 0 || done >= total) {
      return
    }
    const step = Math.floor(done * 10 / total)
    if (step > lastStep) {
      lastStep = step
      onStep(done, total)
    }
  }
}

const migrate = async (ctx: IPicGo, guiApi: GuiApi, $T: Translate, roots: string[] | undefined): Promise<void> => {
  if (ctx.getConfig<boolean>('settings.rename')) {
    const go = await confirm(guiApi, $T, { message: $T('NOTION_MIGRATOR_RENAME_WARNING'), ok: $T('NOTION_MIGRATOR_BUTTON_CONTINUE') })
    if (!go) {
      return
    }
  }
  await exclusive(guiApi, $T, async signal => {
    const rc = createRunContext(ctx, $T, signal)
    notify(guiApi, $T('NOTION_MIGRATOR_SCANNING'), $T('NOTION_MIGRATOR_SCANNING_BODY'))
    const scan = await runScan(rc, roots, { signal, onWarning: msg => { ctx.log.warn(msg) } })
    if (signal.aborted) {
      notify(guiApi, $T('NOTION_MIGRATOR_STOPPED_TITLE'))
      return
    }
    const uploader = currentUploader(ctx)
    const onStep = progressNotifier((done, total) => {
      notify(guiApi, $T('NOTION_MIGRATOR_PROGRESS_TITLE', { done: String(done), total: String(total) }), '')
    })
    const report = await runMigrate(rc, scan, {
      signal,
      confirm: async (plan: Plan) => await confirm(guiApi, $T, {
        message: $T('NOTION_MIGRATOR_CONFIRM_MESSAGE', { count: String(plan.actionable.length), uploader }),
        detail: $T('NOTION_MIGRATOR_CONFIRM_DETAIL'),
        ok: $T('NOTION_MIGRATOR_BUTTON_MIGRATE')
      }),
      onProgress: p => {
        onStep(p.done, p.total)
      }
    })
    notifyDone(guiApi, $T, report)
  })
}

const notifyDone = (guiApi: GuiApi, $T: Translate, report: MigrateReport): void => {
  if (report.planned === 0) {
    notify(guiApi, $T('NOTION_MIGRATOR_NOTHING_TO_MIGRATE'), report.skipped > 0 ? $T('NOTION_MIGRATOR_DONE_BODY', { migrated: '0', failed: '0', skipped: String(report.skipped) }) : '')
    return
  }
  if (report.cancelled) {
    return
  }
  const body = $T('NOTION_MIGRATOR_DONE_BODY', {
    migrated: String(report.migrated),
    failed: String(report.failed),
    skipped: String(report.skipped)
  })
  notify(guiApi, $T(report.aborted ? 'NOTION_MIGRATOR_STOPPED_TITLE' : 'NOTION_MIGRATOR_DONE_TITLE'), body)
}

export const guiMenu = (ctx: IPicGo): IGuiMenuItem[] => {
  const $T = T(ctx)
  const items: IGuiMenuItem[] = [
    {
      label: $T('NOTION_MIGRATOR_MENU_SCAN'),
      handle: guarded(ctx, async (guiApi, $T) => {
        await exclusive(guiApi, $T, async signal => {
          const rc = createRunContext(ctx, $T, signal)
          notify(guiApi, $T('NOTION_MIGRATOR_SCANNING'), $T('NOTION_MIGRATOR_SCANNING_BODY'))
          const scan = await runScan(rc, undefined, { signal, onWarning: msg => { ctx.log.warn(msg) } })
          const pages = countByPage(scan)
          const lines = pages.slice(0, 15).map(p => `${p.count}  ${p.title}`)
          if (pages.length > 15) {
            lines.push('…')
          }
          if (scan.warnings.length > 0) {
            lines.push('', $T('NOTION_MIGRATOR_SCAN_WARNINGS', { count: String(scan.warnings.length) }))
          }
          await guiApi.showMessageBox({
            title: $T('NOTION_MIGRATOR_SCAN_DONE_TITLE'),
            message: scan.targets.length === 0
              ? $T('NOTION_MIGRATOR_SCAN_NONE')
              : $T('NOTION_MIGRATOR_SCAN_SUMMARY', { images: String(scan.targets.length), pages: String(pages.length), scanned: String(scan.stats.pages) }),
            detail: lines.join('\n'),
            type: 'info',
            buttons: [$T('NOTION_MIGRATOR_BUTTON_OK')]
          })
        })
      })
    },
    {
      label: $T('NOTION_MIGRATOR_MENU_MIGRATE_ALL'),
      handle: guarded(ctx, async (guiApi, $T) => {
        await migrate(ctx, guiApi, $T, undefined)
      })
    },
    {
      label: $T('NOTION_MIGRATOR_MENU_MIGRATE_PAGE'),
      handle: guarded(ctx, async (guiApi, $T) => {
        if (current) {
          notify(guiApi, $T('NOTION_MIGRATOR_BUSY'))
          return
        }
        const input = await guiApi.showInputBox({
          title: $T('NOTION_MIGRATOR_INPUT_PAGE_TITLE'),
          placeholder: $T('NOTION_MIGRATOR_INPUT_PAGE_PLACEHOLDER')
        })
        if (!input?.trim()) {
          return
        }
        const id = parseNotionId(input)
        if (!id) {
          throw new ConfigError($T('NOTION_MIGRATOR_INVALID_PAGES', { pages: input.trim() }))
        }
        await migrate(ctx, guiApi, $T, [id])
      })
    },
    {
      label: $T('NOTION_MIGRATOR_MENU_STOP'),
      handle: guarded(ctx, async (guiApi, $T) => {
        if (!current) {
          notify(guiApi, $T('NOTION_MIGRATOR_NOT_RUNNING'))
          return
        }
        current.abort()
        notify(guiApi, $T('NOTION_MIGRATOR_STOPPING'))
      })
    }
  ]
  return items
}
