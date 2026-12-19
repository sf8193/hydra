/** The nats-server config for each host of a two-host hydra: the primary runs the hub, a worker a leaf of it. Pure: the caller writes the text (infra/nats-files.ts). */

export type TlsFiles = { cert: string; key: string; ca: string }
export type Endpoint = { host: string; port: number }

type Common = {
  /** This host's name: its server name, JetStream domain and bucket suffix. */
  host: string
  /** The other host's name. */
  other: string
  stateDir: string
  clientPort: number
  /** NKey public keys of this host's two client users. */
  users: { daemon: string; adapter: string }
  tls: TlsFiles
}
export type HubInput = Common & { role: 'primary'; leafListen: Endpoint; /** The worker's leaf NKey public key. */ leafUser: string }
/** `leafSeed` is a secret, so the config text written from this input is one too. */
export type LeafInput = Common & { role: 'worker'; hub: Endpoint; leafSeed: string }
export type NatsServerInput = HubInput | LeafInput

/** Every bucket a host owns and writes, by kind; the bucket is `hydra_<kind>_<host>`. */
export const HOST_BUCKET_KINDS = ['sess', 'thread', 'status', 'posts', 'inbox', 'seen', 'host'] as const
export type HostBucketKind = (typeof HOST_BUCKET_KINDS)[number]
/** The primary's parsed `[access]`, written by the primary alone. */
export const ACCESS_BUCKET = 'hydra_access'

export const bucketName = (kind: HostBucketKind, host: string) => `hydra_${kind}_${host}`
export const natsDir = (stateDir: string) => `${stateDir.replace(/\/+$/, '')}/nats`
export const jetstreamDir = (stateDir: string) => `${natsDir(stateDir)}/jetstream`
/** The name and options that make `kind`'s bucket on this host a read-only mirror of `origin`'s, under the same name so the deny list covers it. */
export const bucketMirror = (kind: HostBucketKind, origin: string) => [bucketName(kind, origin), { mirror: { name: bucketName(kind, origin), domain: origin } }] as const

const fromPrefix = (from: string) => `hydra.from.${from}`
const durableTail = (to: string, kind: string) => ['to', to, kind]
/** A durable message from one host to a host (itself included). Only `from` may publish it, and only its `LOG` stream captures it. */
export const durableSubject = (from: string, to: string, kind: string) => [fromPrefix(from), ...durableTail(to, kind)].join('.')
/** Everything `host` publishes durably: what its `LOG` stream captures and no other host may publish. */
export const fromSubjects = (host: string) => `${fromPrefix(host)}.>`
/** The chat events `host`'s adapter publishes; only the adapter user may. */
export const eventSubjects = (host: string) => durableSubject(host, '*', 'event')
/** A fresh-only request to `to`, answered by its daemon. No stream captures it. */
export const rpcSubject = (to: string, kind: string) => `rpc.${to}.${kind}`
/** `host`'s stream of everything it publishes durably. */
export const logStream = (host: string) => `hydra_log_${host}`
/** `host`'s stream of what the other host addressed to it, sourced from that host's `LOG`. */
export const inStream = (host: string) => `hydra_in_${host}`
/** The part of `from`'s `LOG` that `to`'s `IN` sources. */
export const inFilter = (from: string, to: string) => durableSubject(from, to, '>')
/** Any `host` subject with more tokens than a durable one. */
const longerThanDurable = (host: string) => [fromPrefix(host), ...durableTail('*', '*').map(() => '*'), '>'].join('.')

/** 30 days in nanoseconds: longer than any sleep, shorter than the 45-day `INBOX`/`SEEN` keys that dedupe these streams. */
export const DURABLE_MAX_AGE_NS = 30 * 24 * 3600 * 1e9
// Only LOG may capture hydra.from subjects: a rogue push consumer can make the primary write any stream's contents to them.
export const logStreamConfig = (host: string) =>
  ({ name: logStream(host), subjects: [fromSubjects(host)], max_age: DURABLE_MAX_AGE_NS, num_replicas: 1 })
/** Everything addressed to `host`, from the other host's `LOG` and its own: the one stream `host`'s drain reads, so no durable consumer sits on a `LOG`. */
export const inStreamConfig = (host: string, other: string) => ({
  name: inStream(host),
  sources: [{ name: logStream(other), domain: other, filter_subject: inFilter(other, host) }, { name: logStream(host), filter_subject: inFilter(host, host) }],
  max_age: DURABLE_MAX_AGE_NS,
  num_replicas: 1,
})

const HOST_NAME = /^[a-z][a-z0-9]*$/
const USER_SEED = /^SU[A-Z2-7]{56}$/
/** Loopback or Tailscale's 100.64/10: the only interfaces the leaf port may bind. Written as four plain octets, so no spelling of "every interface" passes. */
function leafBindable(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const [a, b, c, d] = m.slice(1).map(Number)
  if ([a, b, c, d].some(n => n > 255) || m.slice(1).some(o => o.length > 1 && o.startsWith('0'))) return false
  return a === 127 || (a === 100 && b >= 64 && b <= 127)
}

type HostPair = Pick<NatsServerInput, 'role' | 'host' | 'other'>
const primaryOf = (input: HostPair) => input.role === 'primary' ? input.host : input.other

/** Writes to `host`'s buckets (and `ACCESS` on the primary) and acks to its streams: only `host` may make them. */
function ownedWrites(host: string, primary: string): string[] {
  const buckets = [...HOST_BUCKET_KINDS.map(k => bucketName(k, host)), ...(host === primary ? [ACCESS_BUCKET] : [])]
  const streams = [logStream(host), inStream(host), ...buckets.map(b => `KV_${b}`)]
  return [...buckets.map(b => `$KV.${b}.>`), ...streams.flatMap(st => [`$JS.ACK.${st}.>`, `$JS.ACK.*.*.${st}.>`])]
}

/**
 * What this host's daemon user may never publish: the other host's JetStream API and buckets (a write through a mirror lands on the
 * origin), acks to the other host's streams, the primary's `ACCESS` when this host is a worker, the other host's durable subjects,
 * chat events (the adapter's), and any `hydra.from.<self>` subject longer than a durable one, so no extra token makes or hides an event.
 */
export function daemonPublishDeny(input: HostPair): string[] {
  return [
    `$JS.${input.other}.API.>`,
    ...ownedWrites(input.other, primaryOf(input)),
    fromSubjects(input.other),
    eventSubjects(input.host),
    longerThanDurable(input.host),
  ]
}

/** A host's JetStream API calls that change, remove, pull from or rewind its streams and consumers, or reach past them. */
const API_WRITES = [
  'STREAM.CREATE', 'STREAM.UPDATE', 'STREAM.DELETE', 'STREAM.PURGE', 'STREAM.MSG.DELETE', 'STREAM.SNAPSHOT', 'STREAM.RESTORE',
  'STREAM.PEER', 'STREAM.LEADER', 'CONSUMER.DELETE', 'CONSUMER.DURABLE', 'CONSUMER.PAUSE', 'CONSUMER.UNPIN', 'CONSUMER.LEADER',
  'CONSUMER.RESET', 'CONSUMER.MSG.NEXT', 'ACCOUNT', 'META', 'SERVER',
]

/** What a host's server never hands the other over the link: its rpcs, and its durable subjects raw (the other gets those only through a source). */
export const linkOutboundDeny = (host: string) => [rpcSubject(host, '>'), fromSubjects(host)]

/**
 * What a host's server refuses to take in over the leaf link, whatever the other host's server allows: this host's durable subjects,
 * its buckets (and `ACCESS` on the primary), acks to its streams, the API calls that change its streams or consumers, any consumer
 * create on its `IN` (where its drain's durable lives) and the unnamed create on its `LOG`. Left open, because mirrors and sources
 * need them: reads, named creates on `LOG` and creates on the buckets. Those can add a consumer but reach no durable of ours: none sits there.
 */
export function linkInboundDeny(input: HostPair): string[] {
  return [
    fromSubjects(input.host),
    ...ownedWrites(input.host, primaryOf(input)),
    ...API_WRITES.map(call => `$JS.${input.host}.API.${call}.>`),
    `$JS.${input.host}.API.CONSUMER.CREATE.${logStream(input.host)}`,
    `$JS.${input.host}.API.CONSUMER.CREATE.${inStream(input.host)}`,
    `$JS.${input.host}.API.CONSUMER.CREATE.${inStream(input.host)}.>`,
  ]
}

/** Why this input cannot make a safe config, or undefined. */
export function natsInputRefusal(input: NatsServerInput): string | undefined {
  for (const name of [input.host, input.other]) if (!HOST_NAME.test(name)) return `host name ${JSON.stringify(name)} must be lowercase letters and digits, starting with a letter`
  if (input.host === input.other) return `host and other are both ${input.host}`
  if (!input.stateDir.startsWith('/') || natsDir(input.stateDir) === '/nats') return `the state dir must be an absolute path below /, not ${JSON.stringify(input.stateDir)}`
  const ports = [input.clientPort, input.role === 'primary' ? input.leafListen.port : input.hub.port]
  for (const port of ports) if (!Number.isInteger(port) || port < 1 || port > 65535) return `port ${port} is not 1-65535`
  if (input.role === 'primary' && !leafBindable(input.leafListen.host)) return `the leaf port must bind a loopback or Tailscale IPv4 address, not ${JSON.stringify(input.leafListen.host)}`
  if (input.role === 'worker' && !leafBindable(input.hub.host)) return `the hub must be dialled at a loopback or Tailscale IPv4 address, not ${JSON.stringify(input.hub.host)}`
  if (input.role === 'worker' && !USER_SEED.test(input.leafSeed)) return 'the leaf seed is not an NKey user seed'
  return undefined
}

/** The server config as JSON, which nats-server reads as its own format. Throws on an input `natsInputRefusal` refuses. */
export function natsServerConfig(input: NatsServerInput): string {
  const refusal = natsInputRefusal(input)
  if (refusal) throw new Error(`nats config: ${refusal}`)
  const tls = { cert_file: input.tls.cert, key_file: input.tls.key, ca_file: input.tls.ca }
  const users: object[] = [
    { nkey: input.users.daemon, permissions: { publish: { deny: daemonPublishDeny(input) }, subscribe: { deny: [rpcSubject(input.other, '>')] } }, allowed_connection_types: ['STANDARD'] },
    { nkey: input.users.adapter, permissions: { publish: { allow: [eventSubjects(input.host)] }, subscribe: { allow: ['_INBOX.>'] } }, allowed_connection_types: ['STANDARD'] },
  ]
  if (input.role === 'primary') users.push({ nkey: input.leafUser, permissions: { publish: { deny: linkInboundDeny(input) }, subscribe: { deny: linkOutboundDeny(input.host) } }, allowed_connection_types: ['LEAFNODE'] })
  const leafnodes = input.role === 'primary'
    ? { host: input.leafListen.host, port: input.leafListen.port, tls: { ...tls, verify: true } }
    : { remotes: [{ url: `nats-leaf://${input.hub.host}:${input.hub.port}`, nkey: input.leafSeed, tls, deny_imports: linkInboundDeny(input), deny_exports: linkOutboundDeny(input.host) }] }
  return JSON.stringify({
    server_name: input.host,
    host: '127.0.0.1',
    port: input.clientPort,
    jetstream: { store_dir: jetstreamDir(input.stateDir), domain: input.host },
    authorization: { users },
    leafnodes,
  }, null, 2) + '\n'
}
