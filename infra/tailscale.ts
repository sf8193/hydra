// What this machine's Tailscale says of itself, read with its own CLI. Reading only: hydra never turns anything on.

import { nowMs } from '../shared/clock.js'
import { DEFAULT_WEB_PORT, DEFAULT_WEB_REMOTE_PORT } from '../shared/constants.js'

const APP_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
const ASK_TIMEOUT_MS = 3000
/** The web server's two ports, this Mac's and the one Serve forwards to. */
export function webPorts(): { local: number; remote: number } {
  const port = (name: string, otherwise: number): number => {
    const asked = process.env[name] || String(otherwise)
    if (!/^\d+$/.test(asked)) throw new Error(`${name} is not a port number`)
    return Number(asked)
  }
  return { local: port('HYDRA_WEB_PORT', DEFAULT_WEB_PORT), remote: port('HYDRA_WEB_REMOTE_PORT', DEFAULT_WEB_REMOTE_PORT) }
}

/** After a read that failed, before it is tried again: a stranger's requests must not each start a process. */
const RETRY_MS = 10_000

async function ask(...args: string[]): Promise<unknown> {
  try {
    const run = Bun.spawn([Bun.which('tailscale') ?? APP_BINARY, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: ASK_TIMEOUT_MS, env: { ...process.env, TAILSCALE_BE_CLI: '1' } })
    const out = await new Response(run.stdout).text()
    return await run.exited === 0 ? JSON.parse(out) : undefined
  } catch { return undefined }
}

/** A device of the network and who is signed in on it. */
export type Device = { name: string; os: string; addresses: string[]; login: string }
type Node = { HostName?: string; OS?: string; TailscaleIPs?: string[]; UserID?: number }
type Status = { Self?: Node & { DNSName?: string }; Peer?: Record<string, Node>; User?: Record<string, { LoginName?: string }>; CertDomains?: string[] }

/** This machine's name on the network (lower case), whether it gives it HTTPS, and its devices; undefined when Tailscale does not say. */
export async function tailscaleSelf(): Promise<{ name: string; https: boolean; devices: Device[] } | undefined> {
  const status = await ask('status', '--json') as Status | undefined
  const name = status?.Self?.DNSName?.replace(/\.$/, '').toLowerCase()
  if (!status || !name) return undefined
  const devices = [status.Self!, ...Object.values(status.Peer ?? {})].map(n => ({ name: n.HostName ?? '?', os: n.OS ?? '?', addresses: n.TailscaleIPs ?? [], login: status.User?.[String(n.UserID)]?.LoginName ?? '' }))
  return { name, https: !!status.CertDomains?.length, devices }
}

/** Serve's settings as one text, Funnel's among them; undefined when Tailscale does not say. */
export async function serveConfig(): Promise<string | undefined> {
  const config = await ask('serve', 'status', '--json')
  return config === undefined ? undefined : JSON.stringify(config)
}

const forwards = (config: string, key: 'Proxy' | 'TCPForward', port: number): boolean => new RegExp(`"${key}":"[^"]*(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}(?!\\d)`).test(config)
/** Whether web Serve, which names who asks in headers, forwards to this port of this Mac. */
export const forwardsTo = (config: string, port: number): boolean => forwards(config, 'Proxy', port)

let known: string | undefined
let failedAt = -Infinity
let asking: Promise<unknown> | undefined

/** This machine's name, kept once read; a read that failed is made again by a later call. */
export async function machineName(): Promise<string | undefined> {
  if (known || nowMs() - failedAt < RETRY_MS) return known
  // One read for all who ask while it runs.
  await (asking ??= tailscaleSelf().then(self => { known = self?.name; if (!known) failedAt = nowMs(); asking = undefined }))
  return known
}

/** What is wrong with how Serve is set, to say loudly: a door anyone can pass, or the web app open to the internet. */
export function exposed(config: string, local: number, remote: number): string[] {
  // A raw TCP forward adds and removes no header, so whoever comes through writes them all, and no check here can tell.
  const raw = [local, remote].filter(port => forwards(config, 'TCPForward', port))
  const served = forwardsTo(config, local)
  const funnel = /"AllowFunnel":\{[^}]*:true/.test(config) && (served || forwardsTo(config, remote) || raw.length > 0)
  return [
    ...raw.map(port => `Tailscale forwards raw TCP to port ${port}: any device on the network gets in, unchecked. Turn that forward off`),
    ...(served ? [`Tailscale Serve forwards to port ${local}, this Mac's own door: point it at ${remote}`] : []),
    ...(funnel ? ['Tailscale Funnel is ON on this Mac while the web app is served: check `tailscale funnel status` does not reach it'] : []),
  ]
}
