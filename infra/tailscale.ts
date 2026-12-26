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

/** The local ports Serve forwards to, and those among them the public internet reaches (Funnel); undefined when it does not say. */
export async function servedPorts(): Promise<{ served: number[]; public: number[] } | undefined> {
  const config = await ask('serve', 'status', '--json') as ServeConfig | undefined
  return config && portsOf(config)
}

/** What of `tailscale serve status --json` is read. */
type ServeConfig = {
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>
  TCP?: Record<string, { TCPForward?: string }>
  AllowFunnel?: Record<string, boolean>
  Foreground?: Record<string, ServeConfig>
}

/** Pure. A foreground `tailscale serve` is listed apart from a background one, and a raw TCP forward apart from a web one. */
export function portsOf(config: ServeConfig): { served: number[]; public: number[] } {
  const served: number[] = [], open: number[] = []
  const local = (target?: string) => Number(/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/.exec(String(target))?.[1])
  for (const c of [config, ...Object.values(config.Foreground ?? {})]) {
    for (const [at, web] of Object.entries(c.Web ?? {})) {
      for (const h of Object.values(web.Handlers ?? {})) {
        served.push(local(h.Proxy))
        if (c.AllowFunnel?.[at]) open.push(local(h.Proxy))
      }
    }
    for (const [at, tcp] of Object.entries(c.TCP ?? {})) {
      if (!tcp.TCPForward) continue
      served.push(local(tcp.TCPForward))
      if (Object.entries(c.AllowFunnel ?? {}).some(([host, on]) => on && host.endsWith(`:${at}`))) open.push(local(tcp.TCPForward))
    }
  }
  return { served: served.filter(Boolean), public: open.filter(Boolean) }
}

let known: string | undefined
let failedAt = -Infinity

/** This machine's name, kept once read; a read that failed is made again by a later call. */
export async function machineName(): Promise<string | undefined> {
  if (known || nowMs() - failedAt < RETRY_MS) return known
  known = (await tailscaleSelf())?.name
  if (!known) failedAt = nowMs()
  return known
}

/** What is wrong with how Serve is set, to say loudly at start: the local door served out, or a door open to the internet. */
export function exposed(ports: { served: number[]; public: number[] }, local: number, remote: number): string[] {
  return [
    ...(ports.served.includes(local) ? [`Tailscale Serve forwards to port ${local}, this Mac's own door, which asks for no login: point it at ${remote} or turn it off`] : []),
    ...(ports.public.some(p => p === local || p === remote) ? ['Tailscale Funnel is ON for the web app: it is open to the public internet. Turn it off with `tailscale funnel reset`'] : []),
  ]
}
