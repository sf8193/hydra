// What this machine's Tailscale says of itself, read with its own CLI. Reading only: hydra never turns anything on.

import { nowMs } from '../shared/clock.js'

const APP_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
const ASK_TIMEOUT_MS = 3000
/** After a read that failed, before it is tried again: a stranger's requests must not each start a process. */
const RETRY_MS = 10_000

async function ask(...args: string[]): Promise<unknown> {
  try {
    const run = Bun.spawn([Bun.which('tailscale') ?? APP_BINARY, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: ASK_TIMEOUT_MS })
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

/** Whether it forwards to this port of this Mac, by any of the ways Serve can. */
export const forwardsTo = (config: string, port: number): boolean => new RegExp(`(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}(?!\\d)`).test(config)

let known: string | undefined
let failedAt = -Infinity

/** This machine's name, kept once read; a read that failed is made again by a later call. */
export async function machineName(): Promise<string | undefined> {
  if (known || nowMs() - failedAt < RETRY_MS) return known
  known = (await tailscaleSelf())?.name
  if (!known) failedAt = nowMs()
  return known
}

/** What is wrong with how Serve is set, to say loudly: the local door served out, or the web app open to the internet. */
export function exposed(config: string, local: number, remote: number): string[] {
  const open = /"AllowFunnel":\{[^}]*:true/.test(config) && (forwardsTo(config, local) || forwardsTo(config, remote))
  return [
    ...(forwardsTo(config, local) ? [`Tailscale Serve forwards to port ${local}, this Mac's own door: point it at ${remote}`] : []),
    ...(open ? ['Tailscale Funnel is ON for the web app: it is open to the public internet. Turn it off with `tailscale funnel reset`'] : []),
  ]
}
