// `hydra slack manifest`: print the Slack app manifest for this hydra, from hydra.toml's Slack apps
// ([slack.apps.<id>]; connectors/slack/app.ts). For `manifest` and `token-vars`: stdout only, nothing is written or sent.
// `hydra slack connect`: create/install the `default` connector app (with `router = "main"`), like `hydra init slack`.
// `hydra slack auto-enable-events`: hand over the token that lets hydra turn live events back on (slack-auto-enable-events.ts).

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { resolveConfig, statePlatform } from './helpers.js'
import { formatIssues, loadHydraConfig } from '../config/load.js'
import { systemEnv } from '../infra/load-env.js'
import { slackManifest } from '../connectors/slack/app.js'
import { scanTokenEnvNames } from '../config/token-vars.js'
import { tokenVarRefusal } from '../shared/spawn-env.js'
import { RESERVED_SESSION_NAMES } from '../shared/session-catalog.js'
import { slackConnect } from './slack-connect.js'
import { defaultIO } from './init.js'
import { AUTO_ENABLE_EVENTS } from '../connectors/slack/config-token.js'
import { AUTO_ENABLE_EVENTS_USAGE, autoEnableEvents } from './slack-auto-enable-events.js'

export async function slackCommand(args: string[], stateDirOpt: string | undefined, daemonName?: string): Promise<number> {
  // Hidden, for `scrub-secrets.sh`: the token variables hydra.toml names (any app's, the gateway's, any server's), one per line, so a shell entrypoint unsets a custom one too.
  // Read like the daemon reads them (config/token-vars.ts), valid file or not; a missing file names none.
  if (args.length === 1 && args[0] === 'token-vars') {
    const file = join(stateDirOpt ?? resolveConfig().stateDir, 'hydra.toml')
    // Only what the loader would accept as a token variable: a variable sessions need (`PATH`, `HOME`, `HYDRA_*`…) is never printed, so it is never unset.
    if (existsSync(file)) for (const name of scanTokenEnvNames(readFileSync(file, 'utf8'))) if (!tokenVarRefusal(name)) console.log(name)
    return 0
  }
  if (args[0] === 'connect') {
    let name: string | undefined
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--name' && args[i + 1] && !args[i + 1].startsWith('-')) { name = args[++i]; continue }
      console.error('usage: hydra [--daemon <name>|--state-dir <dir>] slack connect [--name <app>]')
      return 1
    }
    return await slackConnect({ ...(name && { name }), ...(daemonName && { daemonName }), ...(stateDirOpt && { stateDirOpt }) })
  }
  if (args[0] === AUTO_ENABLE_EVENTS) {
    if (args.length > 1) { console.error(AUTO_ENABLE_EVENTS_USAGE); return 1 }
    const stateDir = stateDirOpt ?? resolveConfig(daemonName).stateDir
    return await autoEnableEvents({ ...defaultIO(daemonName ?? statePlatform(stateDir), stateDirOpt), stateDir })
  }
  if (args.length < 1 || args.length > 2 || args[0] !== 'manifest') {
    console.error('usage: hydra [--state-dir <dir>] slack manifest [<app>] | hydra [--daemon <name>|--state-dir <dir>] slack connect [--name <app>] | hydra [--daemon <name>|--state-dir <dir>] slack ' + AUTO_ENABLE_EVENTS)
    return 1
  }
  const name = args[1]
  const cfg = stateDirOpt ? undefined : resolveConfig()
  const stateDir = stateDirOpt ?? cfg!.stateDir
  const path = join(stateDir, 'hydra.toml')
  if (!existsSync(path)) {
    if (name) { console.error(`${path}: none, so there is no app named ${name}`); return 1 }
    console.error(`${path}: none, so the app gets the default name and description and no user scopes`)
    process.stdout.write(slackManifest(undefined))
    return 0
  }
  const r = loadHydraConfig(readFileSync(path, 'utf8'), systemEnv(RESERVED_SESSION_NAMES, stateDir, statePlatform(stateDir, undefined, cfg?.platform), cfg?.configDir))
  if (!r.ok) {
    console.error(`${path}: doesn't load, so no manifest\n${formatIssues(r.errors)}`)
    return 1
  }
  const ids = Object.keys(r.config.slackApps)
  const declared = ids.length ? `declares: ${ids.join(', ')}` : 'declares no Slack app'
  if (name) {
    if (!Object.hasOwn(r.config.slackApps, name)) { console.error(`${path}: no app named ${name}; hydra.toml ${declared}`); return 1 }
    process.stdout.write(slackManifest(r.config.slackApps[name], { several: ids.length > 1 }))
    return 0
  }
  if (ids.length > 1) { console.error(`${path}: declares ${ids.length} Slack apps; pass one: hydra slack manifest <app> (${ids.join(', ')})`); return 1 }
  if (!ids.length) console.error(`${path}: declares no Slack app, so the app gets the default name and description and no user scopes`)
  process.stdout.write(slackManifest(r.config.slackApps[ids[0]]))
  return 0
}
