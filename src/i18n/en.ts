/* eslint-disable no-template-curly-in-string */
export const en = {
  NOTION_MIGRATOR_MENU_SCAN: 'Scan',
  NOTION_MIGRATOR_MENU_MIGRATE_ALL: 'Migrate all',
  NOTION_MIGRATOR_MENU_MIGRATE_PAGE: 'Migrate a page',
  NOTION_MIGRATOR_MENU_STOP: 'Stop',

  NOTION_MIGRATOR_CONFIG_TOKEN: 'Notion token',
  NOTION_MIGRATOR_CONFIG_TOKEN_TIP: 'Personal access token or internal integration secret',
  NOTION_MIGRATOR_CONFIG_ROOT_PAGES: 'Pages',
  NOTION_MIGRATOR_CONFIG_ROOT_PAGES_TIP: 'Page URLs or ids, comma separated. Empty means every page the token can see',
  NOTION_MIGRATOR_CONFIG_INCLUDE: 'Include',
  NOTION_MIGRATOR_CONFIG_INCLUDE_TIP: 'Regular expression on the file name. Empty matches all',
  NOTION_MIGRATOR_CONFIG_EXCLUDE: 'Exclude',
  NOTION_MIGRATOR_CONFIG_EXCLUDE_TIP: 'Regular expression on the file name. Empty excludes none',

  NOTION_MIGRATOR_NO_TOKEN: 'Set a Notion token first: picgo set plugin notion-migrator, or the NOTION_TOKEN environment variable',
  NOTION_MIGRATOR_INVALID_PAGES: 'Not a Notion page URL or id: ${pages}',
  NOTION_MIGRATOR_VERSION_LOW: 'Needs PicGo-Core 3.0.0 or later, current ${version}',
  NOTION_MIGRATOR_ERROR_TITLE: 'Notion migration failed',
  NOTION_MIGRATOR_BUSY: 'A Notion run is already in progress',
  NOTION_MIGRATOR_NOT_RUNNING: 'Nothing is running',
  NOTION_MIGRATOR_STOPPING: 'Stopping after the current image…',

  NOTION_MIGRATOR_SCANNING: 'Scanning Notion…',
  NOTION_MIGRATOR_SCANNING_BODY: 'Large workspaces take a while',
  NOTION_MIGRATOR_SCAN_DONE_TITLE: 'Scan finished',
  NOTION_MIGRATOR_SCAN_NONE: 'No Notion-hosted images found',
  NOTION_MIGRATOR_SCAN_SUMMARY: '${images} Notion-hosted images on ${pages} pages, ${scanned} pages scanned',
  NOTION_MIGRATOR_SCAN_WARNINGS: '${count} warnings, see the PicGo log',
  NOTION_MIGRATOR_WROTE_FILE: 'Wrote ${path}',

  NOTION_MIGRATOR_PLAN: '${count} images to migrate (${resumed} already uploaded), ${skipped} skipped',
  NOTION_MIGRATOR_CONFIRM_TITLE: 'Notion migrator',
  NOTION_MIGRATOR_CONFIRM_MESSAGE: 'Upload ${count} images to ${uploader} and switch the Notion blocks to the new URLs?',
  NOTION_MIGRATOR_CONFIRM_DETAIL: 'Notion files are private links. Most image hosts return public URLs.',
  NOTION_MIGRATOR_RENAME_WARNING: 'Rename before upload is on, so PicGo will ask for a name for every image. Continue?',
  NOTION_MIGRATOR_NEED_YES: 'Not a terminal, pass --yes to confirm',
  NOTION_MIGRATOR_BUTTON_MIGRATE: 'Migrate',
  NOTION_MIGRATOR_BUTTON_CONTINUE: 'Continue',
  NOTION_MIGRATOR_BUTTON_CANCEL: 'Cancel',
  NOTION_MIGRATOR_BUTTON_OK: 'OK',

  NOTION_MIGRATOR_PROGRESS_TITLE: 'Migrating ${done}/${total}',
  NOTION_MIGRATOR_PROGRESS_BODY: 'migrated ${migrated}, failed ${failed}',
  NOTION_MIGRATOR_DONE_TITLE: 'Migration finished',
  NOTION_MIGRATOR_STOPPED_TITLE: 'Migration stopped',
  NOTION_MIGRATOR_DONE_BODY: 'Migrated ${migrated}, failed ${failed}, skipped ${skipped}',
  NOTION_MIGRATOR_DRY_RUN_SUMMARY: 'Dry run: ${pending} images would be migrated, ${skipped} skipped',
  NOTION_MIGRATOR_NOTHING_TO_MIGRATE: 'Nothing to migrate',
  NOTION_MIGRATOR_CANCELLED: 'Cancelled, nothing changed',
  NOTION_MIGRATOR_INPUT_PAGE_TITLE: 'Notion page',
  NOTION_MIGRATOR_INPUT_PAGE_PLACEHOLDER: 'Page URL or id',
  NOTION_MIGRATOR_REPORT_SAVED: 'Report: ${path}'
}

export type ILocalesKey = keyof typeof en
export type ILocales = Record<ILocalesKey, string>
