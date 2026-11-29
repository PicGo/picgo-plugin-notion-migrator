import type { IPicGo } from 'picgo'
import { en, type ILocalesKey } from './en'
import { zh } from './zh-CN'

export type { ILocalesKey }
export type Translate = (key: ILocalesKey, args?: Record<string, string>) => string

const interpolate = (text: string, args: Record<string, string>): string =>
  text.replace(/\$\{(\w+)\}/g, (match, name: string) => args[name] ?? match)

export const initI18n = (ctx: IPicGo): void => {
  if (ctx?.i18n?.addLocale) {
    ctx.i18n.addLocale('zh-CN', zh)
    ctx.i18n.addLocale('en', en)
  }
}

/** Translates through PicGo's i18n, falling back to English when PicGo has no i18n or no entry. */
export const T = (ctx: IPicGo): Translate => (key, args = {}) => {
  if (ctx?.i18n?.translate) {
    const text = ctx.i18n.translate<ILocalesKey>(key, args)
    if (text && text !== key) {
      return text
    }
  }
  return interpolate(en[key], args)
}
