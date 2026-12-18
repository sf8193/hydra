import { describe, expect, test } from 'bun:test'
import { daemonPublishDeny, inStreamConfig, linkInboundDeny, logStreamConfig, natsInputRefusal, natsServerConfig, type HubInput, type LeafInput } from '../nats-config.js'

const SEED = 'SUABW3L7W6FTEAXZD5TZ4KNHEINJSK2BSMZRLZJSKARJSS2W6UB4ZR4D6E'
const tls = { cert: '/s/nats/c.pem', key: '/s/nats/c.key', ca: '/s/nats/ca.pem' }
const hub: HubInput = {
  role: 'primary', host: 'mini', other: 'mbp', stateDir: '/s/mini/', clientPort: 4222,
  users: { daemon: 'UDAEMON', adapter: 'UADAPTER' }, tls, leafListen: { host: '100.64.0.1', port: 7422 }, leafUser: 'ULEAF',
}
const leaf: LeafInput = {
  role: 'worker', host: 'mbp', other: 'mini', stateDir: '/s/mbp', clientPort: 4223,
  users: { daemon: 'UDAEMON2', adapter: 'UADAPTER2' }, tls, hub: { host: '100.64.0.1', port: 7422 }, leafSeed: SEED,
}
const parsed = (input: HubInput | LeafInput) => JSON.parse(natsServerConfig(input))
const user = (config: any, nkey: string) => config.authorization.users.find((u: any) => u.nkey === nkey)

describe('natsServerConfig', () => {
  test('both hosts: client port on loopback only, own domain and server name, store under STATE_DIR/nats, no monitoring port', () => {
    for (const input of [hub, leaf]) {
      const c = parsed(input)
      expect(c.host).toBe('127.0.0.1')
      expect(c.port).toBe(input.clientPort)
      expect(c.server_name).toBe(input.host)
      expect(c.jetstream).toEqual({ store_dir: `${input.stateDir.replace(/\/$/, '')}/nats/jetstream`, domain: input.host })
      for (const key of ['http', 'http_port', 'https', 'https_port', 'monitor_port']) expect(c[key]).toBeUndefined()
      expect(c.no_auth_user).toBeUndefined()
    }
  })

  test('the daemon user is denied the other host\'s API, buckets and durable subjects, and every chat event', () => {
    const buckets = (host: string) => ['sess', 'thread', 'status', 'posts', 'inbox', 'seen', 'host'].map(k => `hydra_${k}_${host}`)
    const acks = (streams: string[]) => streams.flatMap(st => [`$JS.ACK.${st}.>`, `$JS.ACK.*.*.${st}.>`])
    expect(user(parsed(hub), 'UDAEMON').permissions.publish.deny).toEqual([
      '$JS.mbp.API.>', ...buckets('mbp').map(b => `$KV.${b}.>`),
      ...acks(['hydra_log_mbp', 'hydra_in_mbp', ...buckets('mbp').map(b => `KV_${b}`)]),
      'hydra.from.mbp.>', 'hydra.from.mini.to.*.event', 'hydra.from.mini.*.*.*.>',
    ])
    expect(daemonPublishDeny(leaf)).toEqual([
      '$JS.mini.API.>', ...[...buckets('mini'), 'hydra_access'].map(b => `$KV.${b}.>`),
      ...acks(['hydra_log_mini', 'hydra_in_mini', ...[...buckets('mini'), 'hydra_access'].map(b => `KV_${b}`)]),
      'hydra.from.mini.>', 'hydra.from.mbp.to.*.event', 'hydra.from.mbp.*.*.*.>',
    ])
  })

  test('the adapter publishes only its own host\'s chat events', () => {
    expect(user(parsed(leaf), 'UADAPTER2').permissions).toEqual({ publish: { allow: ['hydra.from.mbp.to.*.event'] }, subscribe: { allow: ['_INBOX.>'] } })
  })

  test('client users connect only as clients; the leaf link\'s user only as a leaf', () => {
    const c = parsed(hub)
    for (const k of ['UDAEMON', 'UADAPTER']) expect(user(c, k).allowed_connection_types).toEqual(['STANDARD'])
    expect(user(c, 'ULEAF').allowed_connection_types).toEqual(['LEAFNODE'])
    expect(user(parsed(leaf), 'ULEAF')).toBeUndefined()
  })

  test('the hub refuses, from the leaf link, the primary\'s durable subjects, buckets, acks and every API call that changes its streams', () => {
    const buckets = ['sess', 'thread', 'status', 'posts', 'inbox', 'seen', 'host'].map(k => `hydra_${k}_mini`).concat('hydra_access')
    const calls = ['STREAM.CREATE', 'STREAM.UPDATE', 'STREAM.DELETE', 'STREAM.PURGE', 'STREAM.MSG.DELETE', 'STREAM.SNAPSHOT', 'STREAM.RESTORE',
      'STREAM.PEER', 'STREAM.LEADER', 'CONSUMER.DELETE', 'CONSUMER.DURABLE', 'CONSUMER.PAUSE', 'CONSUMER.UNPIN', 'CONSUMER.LEADER', 'CONSUMER.RESET', 'CONSUMER.MSG.NEXT', 'ACCOUNT', 'META', 'SERVER']
    expect(user(parsed(hub), 'ULEAF').permissions).toEqual({ publish: { deny: [
      'hydra.from.mini.>',
      ...buckets.map(b => `$KV.${b}.>`),
      ...['hydra_log_mini', 'hydra_in_mini', ...buckets.map(b => `KV_${b}`)].flatMap(st => [`$JS.ACK.${st}.>`, `$JS.ACK.*.*.${st}.>`]),
      ...calls.map(c => `$JS.mini.API.${c}.>`),
      '$JS.mini.API.CONSUMER.CREATE.hydra_log_mini',
      '$JS.mini.API.CONSUMER.CREATE.hydra_in_mini',
      '$JS.mini.API.CONSUMER.CREATE.hydra_in_mini.>',
    ] }, subscribe: { deny: ['rpc.mini.>', 'hydra.from.mini.>'] } })
  })

  test('LOG is the only stream that captures hydra.from subjects: IN takes them only through its filtered sources', () => {
    expect(logStreamConfig('mini').subjects).toEqual(['hydra.from.mini.>'])
    expect('subjects' in inStreamConfig('mini', 'mbp')).toBe(false)
  })

  test('a host\'s IN sources what the other host addressed to it and what it addressed to itself', () => {
    expect(inStreamConfig('mini', 'mbp').sources).toEqual([
      { name: 'hydra_log_mbp', domain: 'mbp', filter_subject: 'hydra.from.mbp.to.mini.>' },
      { name: 'hydra_log_mini', filter_subject: 'hydra.from.mini.to.mini.>' },
    ])
  })

  test('the worker refuses from the link what the hub refuses, for its own subjects, buckets, acks and API, but owns no ACCESS', () => {
    const hubSide = linkInboundDeny(hub).map(d => d.replaceAll('mini', 'H')).filter(d => !d.includes('hydra_access'))
    expect(linkInboundDeny(leaf).map(d => d.replaceAll('mbp', 'H'))).toEqual(hubSide)
    expect(linkInboundDeny(leaf).some(d => d.includes('hydra_access'))).toBe(false)
  })

  test('a daemon never subscribes to the other host\'s rpcs', () => {
    expect(user(parsed(hub), 'UDAEMON').permissions.subscribe).toEqual({ deny: ['rpc.mbp.>'] })
    expect(user(parsed(leaf), 'UDAEMON2').permissions.subscribe).toEqual({ deny: ['rpc.mini.>'] })
  })

  test('the hub verifies the leaf\'s certificate; the leaf dials the hub over TLS with its NKey', () => {
    expect(parsed(hub).leafnodes).toEqual({ host: '100.64.0.1', port: 7422, tls: { cert_file: tls.cert, key_file: tls.key, ca_file: tls.ca, verify: true } })
    const { deny_imports, deny_exports, ...remote } = parsed(leaf).leafnodes.remotes[0]
    expect(remote).toEqual({ url: 'nats-leaf://100.64.0.1:7422', nkey: SEED, tls: { cert_file: tls.cert, key_file: tls.key, ca_file: tls.ca } })
    expect(deny_imports).toEqual(linkInboundDeny(leaf))
    expect(deny_exports).toEqual(['rpc.mbp.>', 'hydra.from.mbp.>'])
  })
})

describe('natsInputRefusal', () => {
  test.each(['', '0.0.0.0', '::', '[::]', '::0', '0', '0.0', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', 'mini.lan', '8.8.8.8', '100.128.0.1', '100.63.255.255', '10.0.0.1', '172.16.0.1', '192.168.1.2', '010.0.0.1', '127.0.256.1', '127.0.0.256', '127.256.0.1', '101.64.0.1', '100.064.0.1', '1127.0.0.1', '127.0.0.1 '])('the leaf port binds only a loopback or Tailscale IPv4 address, never %p', host => {
    const input = { ...hub, leafListen: { host, port: 7422 } }
    expect(natsInputRefusal(input)).toContain('must bind a loopback or Tailscale IPv4 address')
    expect(() => natsServerConfig(input)).toThrow('must bind a loopback')
  })

  test.each(['127.0.0.1', '127.255.255.254', '100.64.0.1', '100.127.255.254'])('the leaf port may bind %p', host => {
    expect(natsInputRefusal({ ...hub, leafListen: { host, port: 7422 } })).toBeUndefined()
  })

  test('a malformed leaf seed is refused without echoing it', () => {
    for (const bad of [SEED.slice(0, -1), SEED + 'A', 'SA' + SEED.slice(2), 'SO' + SEED.slice(2), SEED.toLowerCase(), 'X' + SEED])
      expect(natsInputRefusal({ ...leaf, leafSeed: bad })).toBe('the leaf seed is not an NKey user seed')
  })

  test.each(['Mini', 'mini.lan', 'mi>', '*', '', '1mini'])('a host name is one subject token of lowercase letters and digits (%p)', host => {
    expect(natsInputRefusal({ ...hub, host })).toContain('must be lowercase letters and digits')
    expect(natsInputRefusal({ ...leaf, other: host })).toContain('must be lowercase letters and digits')
  })

  test.each(['0.0.0.0', '8.8.8.8', 'evil.example', 'x@y', '1.2.3.4:1/,nats-leaf://z', '10.0.0.1'])('the worker dials the hub only at a loopback or Tailscale address, never %p', host => {
    expect(natsInputRefusal({ ...leaf, hub: { host, port: 7422 } })).toContain('the hub must be dialled at a loopback or Tailscale IPv4 address')
  })

  test.each([0, -1, 65536, 1.5, NaN])('every port is an integer from 1 to 65535, never %p', port => {
    expect(natsInputRefusal({ ...hub, clientPort: port })).toBe(`port ${port} is not 1-65535`)
    expect(natsInputRefusal({ ...hub, leafListen: { host: '100.64.0.1', port } })).toBe(`port ${port} is not 1-65535`)
    expect(natsInputRefusal({ ...leaf, hub: { host: '100.64.0.1', port } })).toBe(`port ${port} is not 1-65535`)
  })

  test.each(['', '/', '//', 'relative/state'])('the state dir is an absolute path below /, never %p', stateDir => {
    expect(natsInputRefusal({ ...hub, stateDir })).toContain('the state dir must be an absolute path below /')
  })

  test('the two hosts differ', () => {
    expect(natsInputRefusal({ ...hub, other: 'mini' })).toBe('host and other are both mini')
  })

  test('the sample inputs are accepted', () => {
    expect(natsInputRefusal(hub)).toBeUndefined()
    expect(natsInputRefusal(leaf)).toBeUndefined()
  })
})
