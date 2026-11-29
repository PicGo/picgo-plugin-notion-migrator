/* eslint-disable no-template-curly-in-string */
import type { ILocales } from './en'

export const zh: ILocales = {
  NOTION_MIGRATOR_MENU_SCAN: '扫描',
  NOTION_MIGRATOR_MENU_MIGRATE_ALL: '全部迁移',
  NOTION_MIGRATOR_MENU_MIGRATE_PAGE: '迁移一个页面',
  NOTION_MIGRATOR_MENU_STOP: '停止',

  NOTION_MIGRATOR_CONFIG_TOKEN: 'Notion 令牌',
  NOTION_MIGRATOR_CONFIG_TOKEN_TIP: '个人访问令牌或内部集成密钥',
  NOTION_MIGRATOR_CONFIG_ROOT_PAGES: '页面',
  NOTION_MIGRATOR_CONFIG_ROOT_PAGES_TIP: '页面链接或 id，用逗号分隔。留空表示令牌能看到的所有页面',
  NOTION_MIGRATOR_CONFIG_INCLUDE: '包含',
  NOTION_MIGRATOR_CONFIG_INCLUDE_TIP: '匹配文件名的正则表达式，留空表示全部',
  NOTION_MIGRATOR_CONFIG_EXCLUDE: '排除',
  NOTION_MIGRATOR_CONFIG_EXCLUDE_TIP: '匹配文件名的正则表达式，留空表示不排除',

  NOTION_MIGRATOR_NO_TOKEN: '请先设置 Notion 令牌：picgo set plugin notion-migrator，或设置环境变量 NOTION_TOKEN',
  NOTION_MIGRATOR_INVALID_PAGES: '不是 Notion 页面链接或 id：${pages}',
  NOTION_MIGRATOR_VERSION_LOW: '需要 PicGo-Core 3.0.0 及以上，当前 ${version}',
  NOTION_MIGRATOR_ERROR_TITLE: 'Notion 迁移失败',
  NOTION_MIGRATOR_BUSY: '已有一个 Notion 任务在运行',
  NOTION_MIGRATOR_NOT_RUNNING: '当前没有运行中的任务',
  NOTION_MIGRATOR_STOPPING: '处理完当前图片后停止…',

  NOTION_MIGRATOR_SCANNING: '正在扫描 Notion…',
  NOTION_MIGRATOR_SCANNING_BODY: '工作区较大时需要一些时间',
  NOTION_MIGRATOR_SCAN_DONE_TITLE: '扫描完成',
  NOTION_MIGRATOR_SCAN_NONE: '没有找到存放在 Notion 的图片',
  NOTION_MIGRATOR_SCAN_SUMMARY: '${pages} 个页面中有 ${images} 张存放在 Notion 的图片，共扫描 ${scanned} 个页面',
  NOTION_MIGRATOR_SCAN_WARNINGS: '${count} 条警告，详见 PicGo 日志',
  NOTION_MIGRATOR_WROTE_FILE: '已写入 ${path}',

  NOTION_MIGRATOR_PLAN: '待迁移 ${count} 张（其中 ${resumed} 张已上传），跳过 ${skipped} 张',
  NOTION_MIGRATOR_CONFIRM_TITLE: 'Notion 迁移',
  NOTION_MIGRATOR_CONFIRM_MESSAGE: '把 ${count} 张图片上传到 ${uploader}，并把 Notion 中的图片块换成新链接？',
  NOTION_MIGRATOR_CONFIRM_DETAIL: 'Notion 里的文件是私有链接，而大多数图床返回的是公开链接。',
  NOTION_MIGRATOR_RENAME_WARNING: '已开启「上传前重命名」，PicGo 会为每张图片弹出重命名窗口。继续吗？',
  NOTION_MIGRATOR_NEED_YES: '当前不是终端，请加 --yes 确认',
  NOTION_MIGRATOR_BUTTON_MIGRATE: '迁移',
  NOTION_MIGRATOR_BUTTON_CONTINUE: '继续',
  NOTION_MIGRATOR_BUTTON_CANCEL: '取消',
  NOTION_MIGRATOR_BUTTON_OK: '好',

  NOTION_MIGRATOR_PROGRESS_TITLE: '迁移中 ${done}/${total}',
  NOTION_MIGRATOR_PROGRESS_BODY: '成功 ${migrated}，失败 ${failed}',
  NOTION_MIGRATOR_DONE_TITLE: '迁移完成',
  NOTION_MIGRATOR_STOPPED_TITLE: '迁移已停止',
  NOTION_MIGRATOR_DONE_BODY: '成功 ${migrated}，失败 ${failed}，跳过 ${skipped}',
  NOTION_MIGRATOR_DRY_RUN_SUMMARY: '演练：将迁移 ${pending} 张，跳过 ${skipped} 张',
  NOTION_MIGRATOR_NOTHING_TO_MIGRATE: '没有需要迁移的图片',
  NOTION_MIGRATOR_CANCELLED: '已取消，没有任何改动',
  NOTION_MIGRATOR_INPUT_PAGE_TITLE: 'Notion 页面',
  NOTION_MIGRATOR_INPUT_PAGE_PLACEHOLDER: '页面链接或 id',
  NOTION_MIGRATOR_REPORT_SAVED: '报告：${path}'
}
