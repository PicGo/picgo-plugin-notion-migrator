import type { IPicGo, IPicGoPluginInterface } from 'picgo'
import { registerCli } from './cli'
import { pluginConfig } from './config'
import { guiMenu } from './gui'
import { initI18n, T } from './i18n'

export = (ctx: IPicGo): IPicGoPluginInterface => {
  initI18n(ctx)
  return {
    register: () => {
      registerCli(ctx)
    },
    config: (ctx: IPicGo) => pluginConfig(ctx, T(ctx)),
    guiMenu
  }
}
