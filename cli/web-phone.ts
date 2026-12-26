// `hydra web phone`: what is still missing before the web app opens on a phone. It changes nothing.

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { loadHydraConfig } from '../config/load.js'
import { exposed, servedPorts, tailscaleSelf } from '../infra/tailscale.js'
import { systemEnv } from '../infra/load-env.js'
import { RESERVED_SESSION_NAMES } from '../shared/session-catalog.js'
import { DEFAULT_WEB_PORT, DEFAULT_WEB_REMOTE_PORT } from '../shared/constants.js'

/** `tailscale_login` as the web hydra's own hydra.toml sets it, or why that file can't be read. */
export function webLogin(cfg: { stateDir: string; configDir?: string }): { login?: string; problem?: string } {
  const path = join(cfg.stateDir, 'hydra.toml')
  if (!existsSync(path)) return {}
  const r = loadHydraConfig(readFileSync(path, 'utf8'), systemEnv(RESERVED_SESSION_NAMES, cfg.stateDir, 'web', cfg.configDir))
  return r.ok ? { login: r.config.tailscaleLogin } : { problem: `${path} does not load, so no login is read from it: run \`hydra config check web\`` }
}

/** Prints each thing missing, or the address to open; true when nothing is. */
export async function webPhone({ login, problem }: { login?: string; problem?: string }, say: (line: string) => void = console.log): Promise<boolean> {
  const local = Number(process.env.HYDRA_WEB_PORT || DEFAULT_WEB_PORT), remote = Number(process.env.HYDRA_WEB_REMOTE_PORT || DEFAULT_WEB_REMOTE_PORT)
  const [self, ports] = await Promise.all([tailscaleSelf(), servedPorts()])
  const missing = [
    ...(problem ? [problem] : login ? [] : ['Login not set: add tailscale_login = "<your Tailscale login>" under [gateways.web] in hydra.toml, then restart hydra']),
    ...(self ? [] : ['Tailscale did not say what this machine is called: is it installed and connected?']),
    ...(self && !self.https ? ['HTTPS is off: turn on HTTPS certificates for the network, in the Tailscale admin console under DNS'] : []),
    ...(ports?.served.includes(remote) ? [] : [`Serve is off for port ${remote}: run \`tailscale serve --bg ${remote}\``]),
    ...(ports ? exposed(ports, local, remote) : []),
  ]
  for (const line of missing) say(`- ${line}`)
  if (!missing.length) say(`Ready: on the phone open https://${self!.name}, then Share, Add to Home Screen.`)
  return !missing.length
}
