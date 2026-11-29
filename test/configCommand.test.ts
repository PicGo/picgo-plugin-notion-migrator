import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { ConfigError } from '../src/config'
import { buildPatch, checkToken, describeConfig, expandHome, hasSetOptions, maskToken, parseTokenFile, readStream, readTokenInput } from '../src/configCommand'
import { T } from '../src/i18n'
import { NetworkError } from '../src/notion/http'
import { MockNotion } from './helpers/mockNotion'

const $T = T(undefined as any)
const PAGE = '0123456789abcdef0123456789abcdef'
const PAGE_ID = '01234567-89ab-cdef-0123-456789abcdef'
const noStdin = async (): Promise<string> => { throw new Error('stdin must not be read') }

describe('maskToken', () => {
  it('keeps a known prefix and the last 4 characters', () => {
    expect(maskToken('ntn_4567890123456789012345678901234567890ab12')).toBe('ntn_…ab12')
    expect(maskToken('secret_abcdefghijklmnopqrstuvwxyz1234')).toBe('secret_…1234')
    expect(maskToken('  some-other-token-value-wxyz \n')).toBe('…wxyz')
  })

  it('shows no characters of short values', () => {
    expect(maskToken('test-token')).toBe('…')
    expect(maskToken('ntn_short')).toBe('ntn_…')
    expect(maskToken('')).toBe('')
  })
})

describe('describeConfig', () => {
  it('reports the env token over the saved one, parsed pages and saved errors', () => {
    const view = describeConfig($T, { token: 'ntn_saved-token-value-1111', rootPages: `https://www.notion.so/x-${PAGE}, nope`, include: '(', exclude: ' \\.gif$ ' }, { NOTION_TOKEN: 'ntn_env-token-value-2222' })
    expect(view.token).toEqual({ set: true, source: 'env', masked: 'ntn_…2222', stored: true })
    expect(view.pages).toEqual([])
    expect(view.exclude).toBe('\\.gif$')
    expect(view.errors).toHaveLength(2)
    expect(view.errors[0]).toBe('Not a Notion page URL or id: nope')
    expect(view.errors[1]).toMatch(/^include: /)
    expect(view.check).toBeNull()
  })

  it('falls back to the saved token, then to none', () => {
    expect(describeConfig($T, { token: 'ntn_saved-token-value-1111', rootPages: PAGE }, {}).token).toEqual({ set: true, source: 'config', masked: 'ntn_…1111', stored: true })
    expect(describeConfig($T, { rootPages: PAGE }, {}).pages).toEqual([PAGE_ID])
    expect(describeConfig($T, {}, { NOTION_TOKEN: ' ' }).token).toEqual({ set: false, source: 'none', masked: null, stored: false })
  })
})

describe('buildPatch', () => {
  it('returns only the given keys, trimmed, with empty strings clearing', async () => {
    expect(await buildPatch($T, { pages: ` ${PAGE} `, exclude: '' }, noStdin)).toEqual({ rootPages: PAGE, exclude: '' })
    expect(await buildPatch($T, { token: ' ntn_abc ' }, noStdin)).toEqual({ token: 'ntn_abc' })
    expect(await buildPatch($T, { token: '' }, noStdin)).toEqual({ token: '' })
  })

  it('rejects invalid pages and regexes like the config validation', async () => {
    await expect(buildPatch($T, { pages: `${PAGE} not-a-page` }, noStdin)).rejects.toThrow('Not a Notion page URL or id: not-a-page')
    await expect(buildPatch($T, { include: '[' }, noStdin)).rejects.toThrow(/^include: Invalid regular expression/)
    await expect(buildPatch($T, { pages: PAGE, exclude: '(' }, noStdin)).rejects.toBeInstanceOf(ConfigError)
  })

  it('reads the token from stdin, trimmed, and rejects empty input', async () => {
    expect(await buildPatch($T, { tokenStdin: true, include: 'png' }, async () => '\n  ntn_from-stdin\r\n')).toEqual({ include: 'png', token: 'ntn_from-stdin' })
    await expect(buildPatch($T, { tokenStdin: true }, async () => ' \n')).rejects.toThrow('No token on stdin')
    await expect(buildPatch($T, { tokenStdin: true }, async () => 'ntn_one\nntn_two')).rejects.toThrow('The token must not contain spaces or line breaks')
  })

  it('reads the token from --token-file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-token-'))
    try {
      fs.writeFileSync(path.join(dir, 'notion.env'), 'NOTION_TOKEN=ntn_from-file\n')
      expect(await buildPatch($T, { tokenFile: path.join(dir, 'notion.env') }, noStdin)).toEqual({ token: 'ntn_from-file' })
      await expect(buildPatch($T, { tokenFile: path.join(dir, 'missing.env') }, noStdin)).rejects.toThrow(`Can't read ${path.join(dir, 'missing.env')}: ENOENT`)
      await expect(buildPatch($T, { tokenFile: dir, tokenStdin: true }, noStdin)).rejects.toThrow('Use only one of')
      await expect(buildPatch($T, { tokenFile: dir, token: 'x' }, noStdin)).rejects.toThrow('Use only one of')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses --token together with --token-stdin', async () => {
    await expect(buildPatch($T, { token: 'x', tokenStdin: true }, noStdin)).rejects.toThrow('Use only one of --token, --token-stdin and --token-file')
  })

  it('knows when no option was given', () => {
    expect(hasSetOptions({})).toBe(false)
    expect(hasSetOptions({ pages: '' })).toBe(true)
    expect(hasSetOptions({ tokenStdin: true })).toBe(true)
    expect(hasSetOptions({ tokenFile: '' })).toBe(true)
  })
})

describe('parseTokenFile', () => {
  const parse = (content: string): string => parseTokenFile($T, content, 'notion.env')

  it('reads a NOTION_TOKEN line among comments and other keys', () => {
    expect(parse('NOTION_TOKEN=ntn_abc')).toBe('ntn_abc')
    expect(parse('# my token\n\nOTHER=1\nNOTION_TOKEN = ntn_abc  \r\n')).toBe('ntn_abc')
    expect(parse('NOTION_TOKEN=ntn_abc # personal token')).toBe('ntn_abc')
  })

  it('allows an export prefix and quotes', () => {
    expect(parse('export NOTION_TOKEN=ntn_abc')).toBe('ntn_abc')
    expect(parse('NOTION_TOKEN="ntn_abc"')).toBe('ntn_abc')
    expect(parse("export NOTION_TOKEN=' ntn_abc '")).toBe('ntn_abc')
  })

  it('reads a bare token', () => {
    expect(parse('\uFEFF# Notion\n  ntn_bare  \n\n')).toBe('ntn_bare')
    expect(parse('"ntn_bare"')).toBe('ntn_bare')
  })

  it('fails without a NOTION_TOKEN line, with several bare lines, or with no token', () => {
    expect(() => parse('NOTION_API_KEY=ntn_abc\nOTHER=1')).toThrow('No NOTION_TOKEN= line in notion.env')
    expect(() => parse('ntn_one\nntn_two')).toThrow('notion.env should hold NOTION_TOKEN=<token> or only the token')
    expect(() => parse('NOTION_TOKEN=')).toThrow('No token in notion.env')
    expect(() => parse('NOTION_TOKEN=""')).toThrow('No token in notion.env')
    expect(() => parse('# only a comment\n')).toThrow('No token in notion.env')
  })

  it('never quotes the file in its messages', () => {
    expect(() => parse('SECRET_THING=ntn_leak')).not.toThrow(/ntn_leak/)
    expect(() => parse('ntn_leak1\nntn_leak2')).not.toThrow(/ntn_leak/)
  })

  it('expands a leading ~', () => {
    expect(expandHome('~/.picgo/notion.env', '/home/me')).toBe(path.join('/home/me', '.picgo/notion.env'))
    expect(expandHome('~', '/home/me')).toBe('/home/me')
    expect(expandHome('a/~/b', '/home/me')).toBe('a/~/b')
  })
})

describe('stdin', () => {
  it('reads a piped stream to the end', async () => {
    expect(await readStream(Readable.from([Buffer.from('ntn_'), 'abc', Buffer.from('\n')]))).toBe('ntn_abc\n')
    expect(await readStream(Readable.from([]))).toBe('')
  })

  it('asks with hidden input in a terminal', async () => {
    const prompts: any[] = []
    const ctx = { cmd: { inquirer: { prompt: async (q: any[]) => { prompts.push(...q); return { token: 'ntn_typed' } } } } } as any
    const tty = Object.assign(Readable.from([]), { isTTY: true }) as any
    expect(await readTokenInput(ctx, tty)).toBe('ntn_typed')
    expect(prompts[0]).toMatchObject({ type: 'password', name: 'token' })
  })
})

describe('checkToken', () => {
  const mock = new MockNotion()

  it('reports the bot and its workspace with one request', async () => {
    const result = await checkToken($T, 'test-token', mock.transport(), { baseUrl: 'https://api.mock/v1', requestsPerSecond: 1000 })
    expect(result).toEqual({ ok: true, type: 'bot', id: mock.botUser.id, name: 'Image migrator', workspace: 'Acme Inc' })
    expect(mock.requests.map(r => [r.method, r.path])).toEqual([['GET', '/v1/users/me']])
    expect(mock.requests[0].headers['notion-version']).toBeTruthy()
  })

  it('returns 401 and network errors instead of throwing', async () => {
    const bad = await checkToken($T, 'wrong', mock.transport(), { baseUrl: 'https://api.mock/v1', requestsPerSecond: 1000 })
    expect(bad).toMatchObject({ ok: false, status: 401, code: 'unauthorized' })
    expect(bad.error).toContain('API token is invalid.')

    let attempts = 0
    const offline = async (): Promise<never> => { attempts++; throw new NetworkError('connect ECONNREFUSED', 'x') }
    const down = await checkToken($T, 'test-token', offline, { requestsPerSecond: 1000, sleep: async () => {} })
    expect(down).toEqual({ ok: false, code: 'network_error', error: 'connect ECONNREFUSED' })
    expect(attempts).toBe(3)
  })

  it('fails without a token', async () => {
    expect(await checkToken($T, '', mock.transport())).toMatchObject({ ok: false, code: 'no_token' })
  })
})
