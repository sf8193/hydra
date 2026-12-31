// `hydra web <phone|app|key>`: which of the web app's commands was asked for.

import { resolveConfig } from './helpers.js'
import { webApp } from './web-app.js'
import { webKeyCommand } from './web-key.js'
import { webAllowed, webPhone } from './web-phone.js'

/** `args`: what follows `web`. The exit code. */
export async function webCommand(args: string[], stateDir: string | undefined): Promise<number> {
  const web = resolveConfig('web', stateDir)
  if (args[0] === 'phone') return await webPhone(webAllowed(web)) ? 0 : 1
  if (args[0] === 'app') return await webApp(web.stateDir) ? 0 : 1
  if (args[0] === 'key') return webKeyCommand(web.stateDir, args.includes('--set'))
  console.error('usage: hydra web phone | hydra web app | hydra web key [--set]')
  return 64
}
