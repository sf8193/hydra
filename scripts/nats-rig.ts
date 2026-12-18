#!/usr/bin/env bun
// Two nats-servers on 127.0.0.1 from the generated configs: `primary` (the hub) and `worker` (a leaf of it). By hand: `bun scripts/nats-rig.ts`.
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { createUser } from '@nats-io/nkeys'
import { connect, nkeyAuthenticator, type NatsConnection } from '@nats-io/transport-node'
import { natsDir, natsServerConfig, type NatsServerInput, type TlsFiles } from '../shared/nats-config.js'
import { SERVER_CONF, writeNatsFiles } from '../infra/nats-files.js'

export const HUB = 'primary'
export const LEAF = 'worker'
export const natsServerBin = () => Bun.which('nats-server')

export type Key = { seed: string; pub: string }
export const newKey = (): Key => { const u = createUser(); return { seed: new TextDecoder().decode(u.getSeed()), pub: u.getPublicKey() } }

/** `n` distinct free loopback ports: all are held open together, so none is handed out twice. */
export async function freePorts(n: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: n }, () => new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => resolve(s))
  })))
  const ports = servers.map(s => (s.address() as { port: number }).port)
  await Promise.all(servers.map(s => new Promise(r => s.close(r))))
  return ports
}

/** A CA and a certificate it signs for each name, with an IP SAN of 127.0.0.1, written as `<name>.pem`/`<name>.key` beside `ca.pem`. */
export function makeCerts(dir: string, names: readonly string[]): Record<string, TlsFiles> {
  const ssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']
  ssl('req', '-x509', ...ec, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=hydra-rig-ca')
  const ext = join(dir, 'ext.cnf')
  writeFileSync(ext,'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n')
  const out: Record<string, TlsFiles> = {}
  for (const name of names) {
    ssl('req', ...ec, '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`)
    ssl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', `0x${crypto.getRandomValues(new Uint32Array(1))[0].toString(16)}`, '-days', '2', '-extfile', ext, '-out', `${name}.pem`)
    out[name] = { cert: join(dir, `${name}.pem`), key: join(dir, `${name}.key`), ca: join(dir, 'ca.pem') }
  }
  return out
}

export type Server = {
  name: string
  stateDir: string
  conf: string
  log: string
  clientPort: number
  proc?: ReturnType<typeof Bun.spawn>
}

/** The server record for one host's state dir under the rig's root. */
export const serverFor = (root: string, name: string, stateDir: string, clientPort: number): Server =>
  ({ name, stateDir, clientPort, conf: join(natsDir(stateDir), SERVER_CONF), log: join(root, `${name}.log`) })

/** nats-server echoes a malformed seed in full; keep any seed-shaped text out of what the rig reports. */
const redactSeeds = (text: string) => text.replace(/\bS[A-Z][A-Z2-7]{50,}/g, '<seed>')

/** Starts the server and waits until it says it is ready (and, for a leaf, until its link is up when `waitLeaf`). */
export async function startServer(s: Server, waitLeaf = false): Promise<void> {
  const bin = natsServerBin()
  if (!bin) throw new Error('nats-server is not on PATH')
  const from = logLength(s)
  s.proc = Bun.spawn([bin, '-c', s.conf, '-l', s.log], { stdout: 'ignore', stderr: 'pipe' })
  try {
    await waitForLog(s, 'Server is ready', from)
    if (waitLeaf) await waitForLog(s, 'Leafnode connection created', from)
  } catch (e) { await stopServer(s); throw e }
}

export async function stopServer(s: Server): Promise<void> {
  if (!s.proc) return
  s.proc.kill('SIGTERM')
  await s.proc.exited
  s.proc = undefined
}

const logLength = (s: Server) => { try { return readFileSync(s.log, 'utf8').length } catch { return 0 } }

export async function waitForLog(s: Server, text: string, from = 0, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    let log = ''
    try { log = readFileSync(s.log, 'utf8').slice(from) } catch {}
    if (log.includes(text)) return
    if (s.proc?.exitCode != null) throw new Error(redactSeeds(`${s.name} exited (${s.proc.exitCode}): ${await new Response(s.proc.stderr as ReadableStream).text()}${log}`))
    await Bun.sleep(50)
  }
  throw new Error(`${s.name}: no "${text}" in ${s.log} after ${timeoutMs} ms`)
}

export type Rig = {
  root: string
  certs: Record<string, TlsFiles>
  keys: { hubDaemon: Key; hubAdapter: Key; leafDaemon: Key; leafAdapter: Key; leafLink: Key }
  leafPort: number
  hub: Server
  leaf: Server
  inputs: { hub: NatsServerInput; leaf: NatsServerInput }
  connect: (s: Server, key: Key) => Promise<NatsConnection>
  stop: () => Promise<void>
}

/** Short pings, so a stopped leaf counts as gone in seconds instead of minutes. A rig-only change to the generated config. */
const fastPings = (config: string) => JSON.stringify({ ...JSON.parse(config), ping_interval: '1s', ping_max: 2 }, null, 2)

/** Writes both hosts' files and starts the hub, then the leaf, waiting for the link. */
export async function startRig(): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'hydra-nats-rig-'))
  try {
    return await startRigIn(root)
  } catch (e) { rmSync(root, { recursive: true, force: true }); throw e }
}

async function startRigIn(root: string): Promise<Rig> {
  const keys = { hubDaemon: newKey(), hubAdapter: newKey(), leafDaemon: newKey(), leafAdapter: newKey(), leafLink: newKey() }
  const certDir = join(root, 'certs')
  mkdirSync(certDir, { mode: 0o700 })
  const certs = makeCerts(certDir, [HUB, LEAF])
  const [hubClient, leafClient, leafPort] = await freePorts(3)
  const hubState = join(root, HUB), leafState = join(root, LEAF)
  const hubInput: NatsServerInput = {
    role: 'primary', host: HUB, other: LEAF, stateDir: hubState, clientPort: hubClient,
    users: { daemon: keys.hubDaemon.pub, adapter: keys.hubAdapter.pub }, tls: certs[HUB],
    leafListen: { host: '127.0.0.1', port: leafPort }, leafUser: keys.leafLink.pub,
  }
  const leafInput: NatsServerInput = {
    role: 'worker', host: LEAF, other: HUB, stateDir: leafState, clientPort: leafClient,
    users: { daemon: keys.leafDaemon.pub, adapter: keys.leafAdapter.pub }, tls: certs[LEAF],
    hub: { host: '127.0.0.1', port: leafPort }, leafSeed: keys.leafLink.seed,
  }
  writeNatsFiles(hubState, { [SERVER_CONF]: fastPings(natsServerConfig(hubInput)) })
  writeNatsFiles(leafState, { [SERVER_CONF]: fastPings(natsServerConfig(leafInput)) })
  const hub = serverFor(root, HUB, hubState, hubClient), leaf = serverFor(root, LEAF, leafState, leafClient)
  const rig: Rig = {
    root, certs, keys, leafPort, hub, leaf, inputs: { hub: hubInput, leaf: leafInput },
    connect: (s, key) => connect({ servers: `127.0.0.1:${s.clientPort}`, authenticator: nkeyAuthenticator(new TextEncoder().encode(key.seed)), reconnectTimeWait: 250 }),
    stop: async () => { await stopServer(leaf); await stopServer(hub); rmSync(root, { recursive: true, force: true }) },
  }
  try {
    await startServer(hub)
    await startServer(leaf, true)
  } catch (e) { await rig.stop(); throw e }
  return rig
}

if (import.meta.main) {
  const rig = await startRig()
  console.log(`rig at ${rig.root}\n  ${HUB}: 127.0.0.1:${rig.hub.clientPort} (leaf port ${rig.leafPort})\n  ${LEAF}: 127.0.0.1:${rig.leaf.clientPort}\nctrl-c (or SIGTERM/SIGHUP) stops both and removes the folder`)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { rig.stop().then(() => process.exit(0)) })
  await new Promise(() => {})
}
