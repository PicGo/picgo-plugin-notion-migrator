import path from 'node:path'
import type { IPicGo, IPluginConfig } from 'picgo'
import { parseNotionIdList } from './notion/ids'
import type { Translate } from './i18n'

export const PLUGIN_NAME = 'picgo-plugin-notion-migrator'
export const CONFIG_KEY = PLUGIN_NAME

export interface UserConfig {
  token?: string
  rootPages?: string
  include?: string
  exclude?: string
}

export interface Settings {
  token: string
  rootPages: string[]
  include?: RegExp
  exclude?: RegExp
}

export class ConfigError extends Error {
  constructor (message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export const getUserConfig = (ctx: IPicGo): UserConfig => ctx.getConfig<UserConfig | undefined>(CONFIG_KEY) ?? {}

export const compileRegExp = (source: string | undefined, field: string): RegExp | undefined => {
  if (!source?.trim()) {
    return undefined
  }
  try {
    return new RegExp(source.trim())
  } catch (e) {
    throw new ConfigError(`${field}: ${(e as Error).message}`)
  }
}

/** Parses the `rootPages` field (URLs or ids, commas/whitespace/new lines) into dashed ids. */
export const parseRootPages = ($T: Translate, value: string | string[] | undefined): string[] => {
  const { ids, invalid } = parseNotionIdList(value)
  if (invalid.length > 0) {
    throw new ConfigError($T('NOTION_MIGRATOR_INVALID_PAGES', { pages: invalid.join(', ') }))
  }
  return ids
}

/** `NOTION_TOKEN` when set, else the saved token; empty when neither is. */
export const tokenSource = (config: UserConfig, env: NodeJS.ProcessEnv = process.env): { token: string, source: 'env' | 'config' | 'none' } => {
  const fromEnv = (env.NOTION_TOKEN ?? '').trim()
  if (fromEnv) {
    return { token: fromEnv, source: 'env' }
  }
  const saved = (config.token ?? '').trim()
  return saved ? { token: saved, source: 'config' } : { token: '', source: 'none' }
}

/**
 * Reads and validates the plugin config. `NOTION_TOKEN` overrides the saved token.
 * Throws ConfigError with a message meant for the user.
 */
export const getSettings = (ctx: IPicGo, $T: Translate, env: NodeJS.ProcessEnv = process.env): Settings => {
  const config = getUserConfig(ctx)
  const { token } = tokenSource(config, env)
  if (!token) {
    throw new ConfigError($T('NOTION_MIGRATOR_NO_TOKEN'))
  }
  return {
    token,
    rootPages: parseRootPages($T, config.rootPages),
    include: compileRegExp(config.include, 'include'),
    exclude: compileRegExp(config.exclude, 'exclude')
  }
}

export const dataDir = (ctx: IPicGo): string => path.join(ctx.baseDir, 'notion-migrator')
export const journalPath = (ctx: IPicGo): string => path.join(dataDir(ctx), 'journal.jsonl')
export const reportsDir = (ctx: IPicGo): string => path.join(dataDir(ctx), 'reports')

/**
 * Test hooks, not shown in the UI: point the client at a mock server and change the request rate.
 */
export const apiOverrides = (env: NodeJS.ProcessEnv = process.env): { baseUrl?: string, requestsPerSecond?: number } => {
  const rps = Number(env.NOTION_MIGRATOR_RPS)
  return {
    baseUrl: env.NOTION_MIGRATOR_API_URL?.trim() ? env.NOTION_MIGRATOR_API_URL.trim() : undefined,
    requestsPerSecond: Number.isFinite(rps) && rps > 0 ? rps : undefined
  }
}

export const pluginConfig = (ctx: IPicGo, $T: Translate): IPluginConfig[] => {
  const config = getUserConfig(ctx)
  return [
    {
      name: 'token',
      type: 'password',
      get alias () { return $T('NOTION_MIGRATOR_CONFIG_TOKEN') },
      get message () { return $T('NOTION_MIGRATOR_CONFIG_TOKEN_TIP') },
      default: config.token ?? '',
      required: true
    },
    {
      name: 'rootPages',
      type: 'input',
      get alias () { return $T('NOTION_MIGRATOR_CONFIG_ROOT_PAGES') },
      get message () { return $T('NOTION_MIGRATOR_CONFIG_ROOT_PAGES_TIP') },
      default: config.rootPages ?? '',
      required: false
    },
    {
      name: 'include',
      type: 'input',
      get alias () { return $T('NOTION_MIGRATOR_CONFIG_INCLUDE') },
      get message () { return $T('NOTION_MIGRATOR_CONFIG_INCLUDE_TIP') },
      default: config.include ?? '',
      required: false
    },
    {
      name: 'exclude',
      type: 'input',
      get alias () { return $T('NOTION_MIGRATOR_CONFIG_EXCLUDE') },
      get message () { return $T('NOTION_MIGRATOR_CONFIG_EXCLUDE_TIP') },
      default: config.exclude ?? '',
      required: false
    }
  ]
}
