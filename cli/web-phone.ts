// `hydra web phone`: what is still missing before the web app opens on a phone. It changes nothing.

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { loadHydraConfig } from '../config/load.js'
import { exposed, forwardsTo, serveConfig, tailscaleSelf } from '../infra/tailscale.js'
import { systemEnv } from '../infra/load-env.js'
import { RESERVED_SESSION_NAMES } from '../shared/session-catalog.js'
import { DEFAULT_WEB_PORT, DEFAULT_WEB_REMOTE_PORT } from '../shared/constants.js'

/** What of the web hydra's hydra.toml says who may come in. */
type Allowed = { login?: string; devices?: string[]; problem?: string }

/** `tailscale_login` and `tailscale_devices` as the web hydra's own hydra.toml sets them, or why that file can't be read. */
export function webAllowed(cfg: { stateDir: string; configDir?: string }): Allowed {
  const path = join(cfg.stateDir, 'hydra.toml')
  if (!existsSync(path)) return {}
  const r = loadHydraConfig(readFileSync(path, 'utf8'), systemEnv(RESERVED_SESSION_NAMES, cfg.stateDir, 'web', cfg.configDir))
  return r.ok ? { login: r.config.tailscaleLogin, devices: r.config.tailscaleDevices } : { problem: `${path} does not load, so no login is read from it: run \`hydra config check web\`` }
}

/** Prints each thing missing, or the address to open; true when nothing is. */
export async function webPhone({ login, devices = [], problem }: Allowed, say: (line: string) => void = console.log): Promise<boolean> {
  const local = Number(process.env.HYDRA_WEB_PORT || DEFAULT_WEB_PORT), remote = Number(process.env.HYDRA_WEB_REMOTE_PORT || DEFAULT_WEB_REMOTE_PORT)
  const [self, serve] = await Promise.all([tailscaleSelf(), serveConfig()])
  const missing = [
    ...(problem ? [problem] : login ? [] : ['Login not set: add tailscale_login = "<your Tailscale login>" under [gateways.web] in hydra.toml, then restart hydra']),
    ...(self ? [] : ['Tailscale did not say what this machine is called: is it installed and connected?']),
    ...(self && !self.https ? ['HTTPS is off: turn on HTTPS certificates for the network, in the Tailscale admin console under DNS'] : []),
    ...(devices.length || problem ? [] : ['No device listed, so every one is refused: add tailscale_devices = ["<address>"] under [gateways.web], with the addresses below']),
    ...(serve && forwardsTo(serve, remote) ? [] : [`Serve is off for port ${remote}: run \`tailscale serve --bg ${remote}\``]),
    ...(serve ? exposed(serve, local, remote) : []),
  ]
  for (const line of missing) say(`- ${line}`)
  // A device reaches this machine by either of its addresses, so each is shown to copy. Never written to the file.
  const theirs = self?.devices.filter(d => login && d.login.toLowerCase() === login.toLowerCase()) ?? []
  if (theirs.length) say(`Devices signed in as ${login} (✓ listed):`)
  for (const d of theirs) say(`  ${d.addresses.some(a => devices.includes(a)) ? '✓' : ' '} ${d.name} (${d.os}): ${d.addresses.map(a => `"${a}"${devices.includes(a) ? ' ✓' : ''}`).join(', ')}`)
  if (!missing.length) say(`Ready: on the phone open https://${self!.name}, then Share, Add to Home Screen.`)
  return !missing.length
}
