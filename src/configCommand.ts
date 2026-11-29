import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IPicGo } from 'picgo'
import { CONFIG_KEY, ConfigError, apiOverrides, compileRegExp, getUserConfig, parseRootPages, tokenSource, type UserConfig } from './config'
import { T, type Translate } from './i18n'
import { NotionApiError, NotionClient } from './notion/client'
import { NetworkError, createPicGoTransport, type HttpTransport } from './notion/http'
import type { SleepFn } from './notion/rateLimit'

export interface ConfigFlags {
  json?: boolean
  check?: boolean
}

export interface SetFlags {
  token?: string
  tokenStdin?: boolean
  tokenFile?: string
  pages?: string
  include?: string
  exclude?: string
}

export interface TokenCheck {
  ok: boolean
  /** `bot` for integration tokens, `person` for some personal access tokens. */
  type?: string
  id?: string
  name?: string
  workspace?: string
  status?: number
  code?: string
  error?: string
}

export interface ConfigView {
  token: {
    set: boolean
    source: 'env' | 'config' | 'none'
    masked: string | null
    /** Whether the config file holds a token, which matters when NOTION_TOKEN overrides it. */
    stored: boolean
  }
  pages: string[]
  include: string
  exclude: string
  /** Saved values the plugin would reject when it runs. */
  errors: string[]
  check: TokenCheck | null
}

const TOKEN_PREFIXES = ['ntn_', 'secret_']

/** Known prefix, an ellipsis and the last 4 characters; short values show no characters at all. */
export const maskToken = (token: string): string => {
  const value = token.trim()
  if (!value) {
    return ''
  }
  const prefix = TOKEN_PREFIXES.find(p => value.startsWith(p)) ?? ''
  const tail = value.length - prefix.length >= 12 ? value.slice(-4) : ''
  return `${prefix}…${tail}`
}

export const describeConfig = ($T: Translate, config: UserConfig, env: NodeJS.ProcessEnv = process.env): ConfigView => {
  const { token, source } = tokenSource(config, env)
  const errors: string[] = []
  let pages: string[] = []
  try {
    pages = parseRootPages($T, config.rootPages)
  } catch (e) {
    errors.push((e as Error).message)
  }
  for (const field of ['include', 'exclude'] as const) {
    try {
      compileRegExp(config[field], field)
    } catch (e) {
      errors.push((e as Error).message)
    }
  }
  return {
    token: { set: token !== '', source, masked: token ? maskToken(token) : null, stored: (config.token ?? '').trim() !== '' },
    pages,
    include: (config.include ?? '').trim(),
    exclude: (config.exclude ?? '').trim(),
    errors,
    check: null
  }
}

/** One `GET /v1/users/me`; resolves with the failure instead of throwing for API and network errors. */
export const checkToken = async ($T: Translate, token: string, transport: HttpTransport, opts: { baseUrl?: string, requestsPerSecond?: number, sleep?: SleepFn } = {}): Promise<TokenCheck> => {
  if (!token) {
    return { ok: false, code: 'no_token', error: $T('NOTION_MIGRATOR_NO_TOKEN') }
  }
  const client = new NotionClient({ token, transport, baseUrl: opts.baseUrl, requestsPerSecond: opts.requestsPerSecond, sleep: opts.sleep, maxRetries: 2 })
  try {
    const me = await client.retrieveMe()
    return { ok: true, type: me.type, id: me.id, name: me.name ?? undefined, workspace: me.bot?.workspace_name ?? undefined }
  } catch (e) {
    if (e instanceof NotionApiError) {
      return { ok: false, status: e.status, code: e.code || undefined, error: e.message }
    }
    if (e instanceof NetworkError) {
      return { ok: false, code: 'network_error', error: e.message }
    }
    throw e
  }
}

export const hasSetOptions = (flags: SetFlags): boolean =>
  flags.token !== undefined || flags.tokenStdin === true || flags.tokenFile !== undefined || flags.pages !== undefined || flags.include !== undefined || flags.exclude !== undefined

const ASSIGNMENT = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/

const unquote = (raw: string): string => {
  const value = raw.trim()
  const quote = value[0]
  if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
    return value.slice(1, -1).trim()
  }
  // Like dotenv, an unquoted value ends at ` #`.
  return value.replace(/\s+#.*$/, '').trim()
}

/**
 * The token from a file: a dotenv-style `NOTION_TOKEN=...` line (optional `export `, quotes, `#` comments),
 * or a file whose only line is the bare token. `file` is only used in messages, which never quote the contents.
 */
export const parseTokenFile = ($T: Translate, content: string, file: string): string => {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  let token: string | undefined
  let assignments = 0
  for (const line of lines) {
    const match = ASSIGNMENT.exec(line)
    if (match) {
      assignments++
      if (match[1] === 'NOTION_TOKEN') {
        token = unquote(match[2])
      }
    }
  }
  if (assignments > 0 && token === undefined) {
    throw new ConfigError($T('NOTION_MIGRATOR_TOKEN_FILE_NO_KEY', { path: file }))
  }
  if (token === undefined) {
    if (lines.length > 1) {
      throw new ConfigError($T('NOTION_MIGRATOR_TOKEN_FILE_FORMAT', { path: file }))
    }
    token = unquote(lines[0] ?? '')
  }
  if (!token) {
    throw new ConfigError($T('NOTION_MIGRATOR_TOKEN_FILE_EMPTY', { path: file }))
  }
  return token
}

export const expandHome = (file: string, home: string = os.homedir()): string =>
  file === '~' ? home : file.startsWith('~/') || file.startsWith('~\\') ? path.join(home, file.slice(2)) : file

export const readTokenFile = ($T: Translate, file: string): string => {
  let content: string
  try {
    content = fs.readFileSync(path.resolve(expandHome(file.trim())), 'utf8')
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    throw new ConfigError($T('NOTION_MIGRATOR_TOKEN_FILE_UNREADABLE', { path: file, reason: err.code ?? err.message }))
  }
  return parseTokenFile($T, content, file)
}

/**
 * Validates every given option the way the plugin validates its config and returns only those keys.
 * An empty string clears a key. Throws ConfigError before anything is written.
 */
export const buildPatch = async ($T: Translate, flags: SetFlags, readToken: () => Promise<string>): Promise<Partial<UserConfig>> => {
  if ([flags.token !== undefined, flags.tokenStdin === true, flags.tokenFile !== undefined].filter(Boolean).length > 1) {
    throw new ConfigError($T('NOTION_MIGRATOR_TOKEN_CONFLICT'))
  }
  const patch: Partial<UserConfig> = {}
  if (flags.pages !== undefined) {
    patch.rootPages = flags.pages.trim()
    parseRootPages($T, patch.rootPages)
  }
  for (const field of ['include', 'exclude'] as const) {
    const value = flags[field]
    if (value !== undefined) {
      patch[field] = value.trim()
      compileRegExp(patch[field], field)
    }
  }
  if (flags.tokenStdin) {
    patch.token = (await readToken()).trim()
    if (!patch.token) {
      throw new ConfigError($T('NOTION_MIGRATOR_TOKEN_EMPTY'))
    }
  } else if (flags.tokenFile !== undefined) {
    patch.token = readTokenFile($T, flags.tokenFile)
  } else if (flags.token !== undefined) {
    patch.token = flags.token.trim()
  }
  if (patch.token && /\s/.test(patch.token)) {
    throw new ConfigError($T('NOTION_MIGRATOR_TOKEN_SPACES'))
  }
  return patch
}

export const readStream = async (stream: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

const printConfig = ($T: Translate, view: ConfigView): void => {
  const line = (label: string, value: string): void => {
    console.log($T('NOTION_MIGRATOR_CONFIG_LINE', { label, value }))
  }
  const source = $T(view.token.source === 'env' ? 'NOTION_MIGRATOR_CONFIG_FROM_ENV' : 'NOTION_MIGRATOR_CONFIG_FROM_CONFIG')
  line($T('NOTION_MIGRATOR_CONFIG_TOKEN'), view.token.set ? `${view.token.masked ?? ''} (${source})` : $T('NOTION_MIGRATOR_CONFIG_NOT_SET'))
  line($T('NOTION_MIGRATOR_CONFIG_ROOT_PAGES'), view.pages.length > 0 ? view.pages.join(', ') : $T('NOTION_MIGRATOR_CONFIG_ALL_PAGES'))
  line($T('NOTION_MIGRATOR_CONFIG_INCLUDE'), view.include || $T('NOTION_MIGRATOR_CONFIG_EMPTY'))
  line($T('NOTION_MIGRATOR_CONFIG_EXCLUDE'), view.exclude || $T('NOTION_MIGRATOR_CONFIG_EMPTY'))
}

const describeUser = ($T: Translate, check: TokenCheck): string => {
  const name = check.name ?? check.id ?? ''
  return check.workspace ? $T('NOTION_MIGRATOR_CHECK_WORKSPACE', { name, workspace: check.workspace }) : name
}

/** `picgo notion config [--json] [--check]` */
export const configCommand = async (ctx: IPicGo, flags: ConfigFlags, env: NodeJS.ProcessEnv = process.env): Promise<void> => {
  const $T = T(ctx)
  const config = getUserConfig(ctx)
  const view = describeConfig($T, config, env)
  if (flags.check) {
    view.check = await checkToken($T, tokenSource(config, env).token, createPicGoTransport(ctx), apiOverrides(env))
    if (!view.check.ok) {
      process.exitCode = 1
    }
  }
  if (flags.json) {
    console.log(JSON.stringify(view, null, 2))
    return
  }
  printConfig($T, view)
  for (const error of view.errors) {
    ctx.log.warn(error)
  }
  if (view.check?.ok) {
    ctx.log.success($T('NOTION_MIGRATOR_CHECK_OK', { who: describeUser($T, view.check) }))
  } else if (view.check) {
    ctx.log.error($T('NOTION_MIGRATOR_CHECK_FAILED', { reason: view.check.error ?? '' }))
  }
}

const OPTION_NAMES: Record<keyof UserConfig, string> = { token: 'token', rootPages: 'pages', include: 'include', exclude: 'exclude' }

/** `picgo notion config set ...`: writes the given keys under the plugin's config key, never echoing the token. */
export const configSetCommand = async (ctx: IPicGo, flags: SetFlags, readToken: () => Promise<string>, env: NodeJS.ProcessEnv = process.env): Promise<void> => {
  const $T = T(ctx)
  const patch = await buildPatch($T, flags, readToken)
  ctx.saveConfig({ [CONFIG_KEY]: { ...getUserConfig(ctx), ...patch } })
  const keys = (Object.keys(patch) as Array<keyof UserConfig>).map(key => {
    const value = patch[key] ?? ''
    if (!value) {
      return `${OPTION_NAMES[key]} (${$T('NOTION_MIGRATOR_CONFIG_CLEARED')})`
    }
    return key === 'token' ? `token ${maskToken(value)}` : OPTION_NAMES[key]
  })
  ctx.log.success($T('NOTION_MIGRATOR_CONFIG_SAVED', { keys: keys.join(', ') }))
  if (patch.token !== undefined && (env.NOTION_TOKEN ?? '').trim()) {
    ctx.log.warn($T('NOTION_MIGRATOR_ENV_OVERRIDES'))
  }
  printConfig($T, describeConfig($T, getUserConfig(ctx), env))
}

/** `--token-stdin`: piped input is read to the end; in a terminal the token is asked for with hidden input. */
export const readTokenInput = async (ctx: IPicGo, stdin: NodeJS.ReadStream = process.stdin): Promise<string> => {
  if (stdin.isTTY) {
    const answer = await ctx.cmd.inquirer.prompt<{ token?: string }>([{
      type: 'password',
      name: 'token',
      mask: '*',
      message: T(ctx)('NOTION_MIGRATOR_CONFIG_TOKEN')
    }])
    return answer.token ?? ''
  }
  return await readStream(stdin)
}
