// The two-host design's JetStream behaviour and security controls, against real nats-servers. CI sets HYDRA_NATS_REQUIRED=1, so a missing binary fails there.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'fs'
import { connect as tcpConnect } from 'net'
import { networkInterfaces } from 'os'
import { join } from 'path'
import { AckPolicy, jetstream, jetstreamManager, type JetStreamManager } from '@nats-io/jetstream'
import { Kvm, type KV } from '@nats-io/kv'
import { connect, type NatsConnection } from '@nats-io/transport-node'
import { freePorts, HUB, LEAF, makeCerts, natsServerBin, newKey, serverFor, startRig, startServer, stopServer, waitForLog, type Rig } from '../../scripts/nats-rig.js'
import { ACCESS_BUCKET, bucketMirror, bucketName, DURABLE_MAX_AGE_NS, durableSubject, inStream, inStreamConfig, jetstreamDir, logStream, logStreamConfig, natsDir, natsServerConfig, rpcSubject, type NatsServerInput } from '../../shared/nats-config.js'
import { natsFilesRefusal, SERVER_CONF, writeNatsFiles } from '../nats-files.js'

const bin = natsServerBin()
const required = process.env.HYDRA_NATS_REQUIRED === '1'
if (!bin && !required) console.warn('nats rig tests skipped: nats-server is not on PATH (brew install nats-server). CI sets HYDRA_NATS_REQUIRED=1 and fails instead.')

test.if(!bin && required)('nats-server is installed where HYDRA_NATS_REQUIRED=1', () => {
  expect(bin).toBeTruthy()
})

async function eventually<T>(what: string, probe: () => Promise<T | undefined | null | false>, timeoutMs = 15_000): Promise<T> {
  const until = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < until) {
    try { const v = await probe(); if (v) return v } catch (e) { last = e }
    await Bun.sleep(100)
  }
  throw new Error(`${what}: not within ${timeoutMs} ms${last ? ` (last error: ${last})` : ''}`)
}

const refusal = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message)
const text = async (kv: KV, key: string) => (await kv.get(key))?.string()
const streamCount = async (jsm: JetStreamManager, name: string) => (await jsm.streams.info(name)).state.messages
let markers = 0
/** Waits until `answerer`'s earlier subscriptions and `asker`'s earlier publishes have crossed the link: each travels in order with the marker. */
async function caughtUp(answerer: NatsConnection, asker: NatsConnection) {
  const subject = `hydra_rig.marker.${++markers}`
  const sub = answerer.subscribe(subject, { callback: (e, m) => { if (!e) m.respond('ok') } })
  await eventually(subject, () => asker.request(subject, '', { timeout: 1000 }).then(() => true, () => false))
  sub.unsubscribe()
}

describe.skipIf(!bin)('the rig, as the two-host design needs it', () => {
  let rig: Rig
  let hub: NatsConnection, leaf: NatsConnection
  let hubSess: KV, hubMirrorOfLeaf: KV, leafSess: KV, leafMirrorOfHub: KV
  let hubJsm: JetStreamManager, leafJsm: JetStreamManager
  const sessHub = bucketName('sess', HUB), sessLeaf = bucketName('sess', LEAF)
  const streams = () => [[hubJsm, logStream(HUB)], [hubJsm, inStream(HUB)], [leafJsm, logStream(LEAF)], [leafJsm, inStream(LEAF)]] as const

  beforeAll(async () => {
    rig = await startRig()
    hub = await rig.connect(rig.hub, rig.keys.hubDaemon)
    leaf = await rig.connect(rig.leaf, rig.keys.leafDaemon)
    hubJsm = await jetstreamManager(hub)
    leafJsm = await jetstreamManager(leaf)
    hubSess = await new Kvm(hub).create(sessHub, { history: 1 })
    leafSess = await new Kvm(leaf).create(sessLeaf, { history: 1 })
    leafMirrorOfHub = await new Kvm(leaf).create(...bucketMirror('sess', HUB))
    hubMirrorOfLeaf = await new Kvm(hub).create(...bucketMirror('sess', LEAF))
    for (const [jsm, self, other] of [[hubJsm, HUB, LEAF], [leafJsm, LEAF, HUB]] as const) {
      await jsm.streams.add(logStreamConfig(self))
      await jsm.streams.add(inStreamConfig(self, other))
    }
  }, 60_000)

  afterAll(async () => {
    await Promise.allSettled([hub?.close(), leaf?.close()])
    await rig?.stop()
  })

  test('both generated configs pass nats-server -t', () => {
    for (const s of [rig.hub, rig.leaf]) expect(spawnSync(bin!, ['-c', s.conf, '-t'], { encoding: 'utf8' }).stderr).toContain('is valid')
  })

  test('LOG and IN keep 30 days', async () => {
    expect(DURABLE_MAX_AGE_NS).toBe(2_592_000_000_000_000)
    for (const [jsm, n] of streams()) expect((await jsm.streams.info(n)).config.max_age).toBe(DURABLE_MAX_AGE_NS)
  })

  test('a mirror across domains serves get, keys and watch, and a delete reaches it', async () => {
    await hubSess.put('p1', 'one')
    expect(await eventually('mirror has p1', () => text(leafMirrorOfHub, 'p1'))).toBe('one')
    expect(await Array.fromAsync(await leafMirrorOfHub.keys())).toContain('p1')
    const watch = await leafMirrorOfHub.watch({ key: 'p1', include: 'updates' })
    const seen = (async () => { for await (const e of watch) if (e.operation === 'DEL') return e.key })()
    await hubSess.delete('p1')
    expect(await seen).toBe('p1')
    watch.stop()
    expect((await leafMirrorOfHub.get('p1'))?.operation).toBe('DEL')
  }, 30_000)

  test('the worker cannot write the primary\'s bucket, through the mirror or directly; the hub cannot write the worker\'s', async () => {
    expect(await refusal(leafMirrorOfHub.put('p6', 'forged'))).toContain(`Permissions Violation for Publish to "$JS.${HUB}.API.`)
    expect(await refusal(jetstream(leaf).publish(`$KV.${sessHub}.p6`, 'forged'))).toContain('Permissions Violation')
    expect(await refusal(hubMirrorOfLeaf.put('p6', 'forged'))).toContain(`Permissions Violation for Publish to "$JS.${LEAF}.API.`)
    expect(await refusal(jetstream(hub).publish(`$KV.${sessLeaf}.p6`, 'forged'))).toContain('Permissions Violation')
    expect(await hubSess.get('p6')).toBeNull()
    expect(await leafSess.get('p6')).toBeNull()
  })

  test('under those denies, mirrors and sources still flow both ways', async () => {
    await hubSess.put('flow', 'from-primary')
    await leafSess.put('flow', 'from-worker')
    await jetstream(hub).publish(durableSubject(HUB, LEAF, 'deliver'), 'to-worker')
    await jetstream(leaf).publish(durableSubject(LEAF, HUB, 'deliver'), 'to-primary')
    expect(await eventually('leaf mirror', () => text(leafMirrorOfHub, 'flow'))).toBe('from-primary')
    expect(await eventually('hub mirror', () => text(hubMirrorOfLeaf, 'flow'))).toBe('from-worker')
    await eventually('worker IN sourced', async () => await streamCount(leafJsm, inStream(LEAF)) >= 1)
    await eventually('primary IN sourced', async () => await streamCount(hubJsm, inStream(HUB)) >= 1)
  }, 30_000)

  test('a durable message is stored once in its sender\'s LOG, and in the addressee\'s IN; an rpc is stored nowhere', async () => {
    const counts = async () => Object.fromEntries(await Promise.all(streams().map(async ([jsm, n]) => [n, await streamCount(jsm, n)] as const)))
    for (const [nc, self, other] of [[hub, HUB, LEAF], [leaf, LEAF, HUB]] as const) {
      const before = await counts()
      await jetstream(nc).publish(durableSubject(self, other, 'deliver'), 'addressed')
      await jetstream(nc).publish(durableSubject(self, self, 'deliver'), 'self')
      expect(await refusal(nc.request(rpcSubject(other, 'spawn'), 'fresh', { timeout: 2000 }))).toContain('no responders')
      nc.publish(rpcSubject(self, 'kill'), 'fresh')
      await eventually(`IN_${other} and IN_${self} sourced`, async () => {
        const now = await counts()
        return now[inStream(other)] === before[inStream(other)] + 1 && now[inStream(self)] === before[inStream(self)] + 1
      })
      await Bun.sleep(1000)
      expect(await counts()).toEqual({
        ...before,
        [logStream(self)]: before[logStream(self)] + 2,
        [inStream(other)]: before[inStream(other)] + 1,
        [inStream(self)]: before[inStream(self)] + 1,
      })
    }
  }, 30_000)

  test('neither host publishes the other\'s durable subjects', async () => {
    expect(await refusal(jetstream(hub).publish(durableSubject(LEAF, HUB, 'deliver'), 'forged'))).toContain('Permissions Violation')
    expect(await refusal(jetstream(leaf).publish(durableSubject(HUB, LEAF, 'deliver'), 'forged'))).toContain('Permissions Violation')
    expect(await refusal(jetstream(leaf).publish(durableSubject(HUB, HUB, 'deliver'), 'forged'))).toContain('Permissions Violation')
  })

  test('neither host acks the other\'s deliveries; its own acks still land', async () => {
    for (const [own, owner, otherNc] of [[hubJsm, hub, leaf], [leafJsm, leaf, hub]] as const) {
      const self = owner === hub ? HUB : LEAF
      await own.consumers.add(logStream(self), { durable_name: 'acktest', ack_policy: AckPolicy.Explicit })
      await jetstream(owner).publish(durableSubject(self, self, 'deliver'), 'to-ack')
      const m = await (await jetstream(owner).consumers.get(logStream(self), 'acktest')).next()
      const { stream, consumer, deliveryCount, streamSequence, deliverySequence, pending } = m!.info
      const ackSubject = `$JS.ACK.${stream}.${consumer}.${deliveryCount}.${streamSequence}.${deliverySequence}.${m!.timestampNanos}.${pending}`
      expect(await refusal(otherNc.request(ackSubject, '+TERM', { timeout: 2000 }))).toContain('Permissions Violation')
      expect(await m!.ackAck()).toBe(true)
      await own.consumers.delete(logStream(self), 'acktest')
    }
  })

  test('only a host\'s own daemon answers its rpcs', async () => {
    leaf.subscribe(rpcSubject(HUB, 'probe'), { callback: (e, m) => { if (!e) m.respond('forged-by-worker') } })
    await caughtUp(leaf, hub)
    expect(await refusal(hub.request(rpcSubject(HUB, 'probe'), '', { timeout: 2000 }))).toContain('no responders')
    hub.subscribe(rpcSubject(HUB, 'probe2'), { callback: (e, m) => { if (!e) m.respond('primary') } })
    expect(await eventually('the primary answering the worker', () => leaf.request(rpcSubject(HUB, 'probe2'), '', { timeout: 1000 }).then(m => m.string(), () => undefined))).toBe('primary')
  }, 30_000)

  test('a leaf stopped past the ping timeout catches up on the hub\'s writes once it runs again', async () => {
    const before = await streamCount(leafJsm, inStream(LEAF))
    const from = readFileSync(rig.hub.log, 'utf8').length
    rig.leaf.proc!.kill('SIGSTOP')
    try {
      await waitForLog(rig.hub, 'Stale Connection', from, 20_000)
      await jetstream(hub).publish(durableSubject(HUB, LEAF, 'deliver'), 'while-asleep')
      await hubSess.put('p4', 'while-asleep')
    } finally { rig.leaf.proc!.kill('SIGCONT') }
    await eventually('worker IN caught up', async () => await streamCount(leafJsm, inStream(LEAF)) > before, 30_000)
    expect(await eventually('mirror caught up', () => text(leafMirrorOfHub, 'p4'), 30_000)).toBe('while-asleep')
  }, 90_000)

  test('with the hub down the leaf serves its own KV and streams and a stale mirror; after a hub restart its sources and mirrors resume', async () => {
    const inMiniBefore = await streamCount(hubJsm, inStream(HUB))
    await hubSess.put('p2-stale', 'before-hub-down')
    await eventually('mirror has p2-stale', () => text(leafMirrorOfHub, 'p2-stale'))
    const leafLogAt = readFileSync(rig.leaf.log, 'utf8').length
    await hub.close()
    await stopServer(rig.hub)
    await leafSess.put('p2', 'hub-down')
    expect(await text(leafSess, 'p2')).toBe('hub-down')
    await jetstream(leaf).publish(durableSubject(LEAF, HUB, 'deliver'), 'while-hub-down')
    expect(await text(leafMirrorOfHub, 'p2-stale')).toBe('before-hub-down')

    await startServer(rig.hub)
    await waitForLog(rig.leaf, 'Leafnode connection created', leafLogAt, 30_000)
    hub = await rig.connect(rig.hub, rig.keys.hubDaemon)
    hubJsm = await jetstreamManager(hub)
    hubMirrorOfLeaf = await new Kvm(hub).open(sessLeaf)
    // P5 measured 20-35 s before the hub's source and mirror of the leaf flow again.
    await eventually('the primary\'s IN has what the worker sent while the hub was down', async () => await streamCount(hubJsm, inStream(HUB)) > inMiniBefore, 75_000)
    expect(await eventually('hub mirror resumed', () => text(hubMirrorOfLeaf, 'p2'), 75_000)).toBe('hub-down')
  }, 180_000)
})

describe.skipIf(!bin)('the security controls', () => {
  let rig: Rig
  beforeAll(async () => { rig = await startRig() }, 60_000)
  afterAll(async () => { await rig?.stop() })

  const ip = Object.values(networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)?.address

  test.skipIf(!ip && !required)('nothing listens on a non-loopback address: client ports and the leaf port refuse', async () => {
    expect(ip).toBeTruthy()
    for (const port of [rig.hub.clientPort, rig.leaf.clientPort, rig.leafPort]) {
      const outcome = await new Promise<string>(resolve => {
        const s = tcpConnect({ host: ip!, port, timeout: 3000 })
        s.once('connect', () => { s.destroy(); resolve('connected') })
        s.once('timeout', () => { s.destroy(); resolve('timeout') })
        s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message))
      })
      expect(`${port}: ${outcome}`).toBe(`${port}: ECONNREFUSED`)
    }
  })

  test('an anonymous client, an unknown NKey and the leaf link\'s NKey are refused on the client port', async () => {
    for (const s of [rig.hub, rig.leaf]) {
      expect(await refusal(connect({ servers: `127.0.0.1:${s.clientPort}`, reconnect: false }))).toContain('Authorization Violation')
      expect(await refusal(rig.connect(s, newKey()))).toContain('Authorization Violation')
    }
    expect(await refusal(rig.connect(rig.hub, rig.keys.leafLink))).toContain('Authorization Violation')
  })

  test('only the adapter user publishes chat events, and the adapter publishes nothing else', async () => {
    const daemon = await rig.connect(rig.hub, rig.keys.hubDaemon)
    const adapter = await rig.connect(rig.hub, rig.keys.hubAdapter)
    try {
      await (await jetstreamManager(daemon)).streams.add(logStreamConfig(HUB))
      for (const to of [HUB, LEAF]) {
        expect(await refusal(jetstream(daemon).publish(durableSubject(HUB, to, 'event'), 'forged'))).toContain('Permissions Violation')
        for (const forged of [`${durableSubject(HUB, to, 'event')}.x`, durableSubject(HUB, to, 'x.event'), durableSubject(HUB, to, 'x.y.event'), `hydra.from.${HUB}.x.${to}.y.event`])
          expect(await refusal(jetstream(daemon).publish(forged, 'forged'))).toContain('Permissions Violation')
        expect(await refusal(jetstream(adapter).publish(durableSubject(HUB, to, 'event'), 'real'))).toBe('allowed')
      }
      expect(await refusal(jetstream(adapter).publish(durableSubject(HUB, LEAF, 'deliver'), 'x'))).toContain('Permissions Violation')
      expect(await refusal(jetstream(adapter).publish(durableSubject(LEAF, HUB, 'event'), 'forged'))).toContain('Permissions Violation')
      expect(await refusal(adapter.request(rpcSubject(LEAF, 'spawn'), 'x', { timeout: 2000 }))).toContain('Permissions Violation')
    } finally { await Promise.allSettled([daemon.close(), adapter.close()]) }
  })

  /** Starts a second worker from the real leaf's config with `change` applied: whether a message published on it reaches the hub, and what the hub logged meanwhile. */
  async function rogueLeaf(name: string, change: (remote: Record<string, any>) => void): Promise<{ linked: boolean; hubLog: string }> {
    const stateDir = join(rig.root, name)
    const input: NatsServerInput = { ...rig.inputs.leaf, host: name, stateDir, clientPort: (await freePorts(1))[0] }
    const config = JSON.parse(natsServerConfig(input))
    change(config.leafnodes.remotes[0])
    writeNatsFiles(stateDir, { [SERVER_CONF]: JSON.stringify(config) })
    const s = serverFor(rig.root, name, stateDir, input.clientPort)
    const from = readFileSync(rig.hub.log, 'utf8').length
    const conns: NatsConnection[] = []
    try {
      const listener = await rig.connect(rig.hub, rig.keys.hubDaemon)
      conns.push(listener)
      let linked = false
      listener.subscribe(`rig.${name}`, { max: 1, callback: () => { linked = true } })
      await startServer(s)
      const sender = await rig.connect(s, rig.keys.leafDaemon)
      conns.push(sender)
      const until = Date.now() + 5000
      while (Date.now() < until && !linked) { sender.publish(`rig.${name}`, 'hello'); await Bun.sleep(200) }
      return { linked, hubLog: readFileSync(rig.hub.log, 'utf8').slice(from) }
    } finally {
      await Promise.allSettled(conns.map(c => c.close()))
      await stopServer(s)
    }
  }

  test('the leaf link needs TLS, a certificate from our CA and the leaf NKey', async () => {
    expect((await rogueLeaf('control', () => {})).linked).toBe(true)
    const plaintext = await rogueLeaf('plaintext', r => { delete r.tls })
    expect(plaintext.linked).toBe(false)
    expect(plaintext.hubLog).toContain('TLS leafnode handshake error')
    const wrongKey = await rogueLeaf('wrongkey', r => { r.nkey = newKey().seed })
    expect(wrongKey.linked).toBe(false)
    expect(wrongKey.hubLog).toContain('authentication error')
    const other = join(rig.root, 'other-ca')
    mkdirSync(other, { mode: 0o700 })
    const foreign = makeCerts(other, ['rogue'])['rogue']
    const foreignCert = await rogueLeaf('foreigncert', r => { Object.assign(r.tls, { cert_file: foreign.cert, key_file: foreign.key }) })
    expect(foreignCert.linked).toBe(false)
    expect(foreignCert.hubLog).toContain('TLS leafnode handshake error')
  }, 60_000)

  test('the JetStream store lives under STATE_DIR/nats, and that folder is 0700', () => {
    for (const s of [rig.hub, rig.leaf]) {
      const config = JSON.parse(readFileSync(s.conf, 'utf8'))
      expect(config.jetstream.store_dir).toBe(jetstreamDir(s.stateDir))
      expect(existsSync(join(jetstreamDir(s.stateDir), 'jetstream'))).toBe(true)
      expect(lstatSync(natsDir(s.stateDir)).mode & 0o777).toBe(0o700)
      expect(natsFilesRefusal(s.stateDir, [SERVER_CONF])).toBeUndefined()
    }
  })
})

describe.skipIf(!bin)('a worker whose own server enforces nothing', () => {
  let rig: Rig
  let hub: NatsConnection, rogue: NatsConnection
  let hubJsm: JetStreamManager

  beforeAll(async () => {
    rig = await startRig()
    await stopServer(rig.leaf)
    const config = JSON.parse(readFileSync(rig.leaf.conf, 'utf8'))
    for (const u of config.authorization.users) delete u.permissions
    writeNatsFiles(rig.leaf.stateDir, { [SERVER_CONF]: JSON.stringify(config) })
    await startServer(rig.leaf, true)
    hub = await rig.connect(rig.hub, rig.keys.hubDaemon)
    rogue = await rig.connect(rig.leaf, rig.keys.leafDaemon)
    hubJsm = await jetstreamManager(hub)
    const roguesJsm = await jetstreamManager(rogue)
    await hubJsm.streams.add(logStreamConfig(HUB))
    await roguesJsm.streams.add(logStreamConfig(LEAF))
    await hubJsm.streams.add(inStreamConfig(HUB, LEAF))
    await roguesJsm.streams.add(inStreamConfig(LEAF, HUB))
    await (await new Kvm(hub).create(bucketName('sess', HUB), { history: 1 })).put('k', 'primary')
    await new Kvm(hub).create(ACCESS_BUCKET, { history: 1 })
    await jetstream(hub).publish(durableSubject(HUB, HUB, 'deliver'), 'kept')
  }, 60_000)

  afterAll(async () => {
    await Promise.allSettled([hub?.close(), rogue?.close()])
    await rig?.stop()
  })

  test('a push consumer the stripped worker aims at the primary\'s subjects writes nothing into its LOG', async () => {
    const before = await streamCount(hubJsm, logStream(HUB))
    rogue.subscribe(durableSubject(HUB, HUB, 'event'), { callback: () => {} })
    await rogue.flush()
    const remote = await jetstreamManager(rogue, { domain: HUB })
    expect(await refusal(remote.consumers.add(`KV_${bucketName('sess', HUB)}`, { name: 'pusher', deliver_subject: durableSubject(HUB, HUB, 'event'), ack_policy: AckPolicy.None }))).toBe('allowed')
    await Bun.sleep(1500)
    expect(await streamCount(hubJsm, logStream(HUB))).toBe(before)
  }, 30_000)

  test('the stripped worker cannot answer the primary\'s rpcs', async () => {
    rogue.subscribe(rpcSubject(HUB, 'spawn'), { callback: (e, m) => { if (!e) m.respond('forged-by-worker') } })
    await caughtUp(rogue, hub)
    expect(await refusal(hub.request(rpcSubject(HUB, 'spawn'), '', { timeout: 2000 }))).toContain('no responders')
  }, 30_000)

  test('control: the stripped worker still links, mirrors the primary and reaches its IN', async () => {
    const mirror = await new Kvm(rogue).create(...bucketMirror('sess', HUB))
    expect(await eventually('mirror', () => text(mirror, 'k'))).toBe('primary')
    const before = await streamCount(hubJsm, inStream(HUB))
    await jetstream(rogue).publish(durableSubject(LEAF, HUB, 'deliver'), 'legit')
    await eventually('IN sourced', async () => await streamCount(hubJsm, inStream(HUB)) === before + 1)
  }, 30_000)

  test('the hub refuses what would rewind, drain, rewrite, ack or delete the primary\'s drain on its IN', async () => {
    const durable = 'drain'
    await hubJsm.consumers.add(inStream(HUB), { durable_name: durable, ack_policy: AckPolicy.Explicit, max_deliver: 5 })
    for (const n of [1, 2, 3]) await jetstream(hub).publish(durableSubject(HUB, HUB, 'deliver'), `self-${n}`)
    await eventually('IN has the self-addressed messages', async () => (await hubJsm.consumers.info(inStream(HUB), durable)).num_pending >= 3)
    const held = await (await jetstream(hub).consumers.get(inStream(HUB), durable)).next()
    const { stream, consumer, deliveryCount, streamSequence, deliverySequence, pending } = held!.info
    const before = await hubJsm.consumers.info(inStream(HUB), durable)
    const remote = await jetstreamManager(rogue, { domain: HUB })
    const api = (call: string) => `$JS.${HUB}.API.CONSUMER.${call}.${inStream(HUB)}.${durable}`
    await Promise.allSettled([
      rogue.request(api('RESET'), JSON.stringify({ seq: 100 }), { timeout: 1000 }),
      rogue.request(api('MSG.NEXT'), JSON.stringify({ batch: 5, expires: 500_000_000 }), { timeout: 1000 }),
      remote.consumers.update(inStream(HUB), durable, { max_deliver: 1, filter_subject: 'nothing' }),
      remote.consumers.add(inStream(HUB), { durable_name: durable, ack_policy: AckPolicy.Explicit, filter_subject: 'nothing' }),
      remote.consumers.add(inStream(HUB), { durable_name: 'rogue', ack_policy: AckPolicy.Explicit }),
      remote.consumers.delete(inStream(HUB), durable),
      rogue.request(`$JS.${HUB}.API.CONSUMER.CREATE.${inStream(HUB)}`, JSON.stringify({ stream_name: inStream(HUB), config: { name: durable, ack_policy: 'explicit', filter_subject: 'nothing' } }), { timeout: 1000 }),
      rogue.request(`$JS.${HUB}.API.CONSUMER.CREATE.${logStream(HUB)}`, JSON.stringify({ stream_name: logStream(HUB), config: { name: 'unnamed-form', ack_policy: 'explicit' } }), { timeout: 1000 }),
    ])
    rogue.publish(`$JS.ACK.${stream}.${consumer}.${deliveryCount}.${streamSequence}.${deliverySequence}.${held!.timestampNanos}.${pending}`, '+ACK')
    await caughtUp(hub, rogue)
    const after = await hubJsm.consumers.info(inStream(HUB), durable)
    expect([after.num_pending, after.num_ack_pending, after.delivered.stream_seq, after.config.filter_subject, after.config.max_deliver])
      .toEqual([before.num_pending, before.num_ack_pending, before.delivered.stream_seq, before.config.filter_subject, before.config.max_deliver])
    expect(await Array.fromAsync(hubJsm.consumers.list(inStream(HUB)), c => c.name)).toEqual([durable])
    expect(await Array.fromAsync(hubJsm.consumers.list(logStream(HUB)), c => c.name)).not.toContain('unnamed-form')
  }, 30_000)

  test('the hub refuses what the worker\'s own server let through: forged events, purges, deletes and stream rewrites', async () => {
    const remote = await jetstreamManager(rogue, { domain: HUB })
    const logBefore = await streamCount(hubJsm, logStream(HUB))
    await refusal(jetstream(rogue).publish(durableSubject(HUB, HUB, 'event'), 'forged', { timeout: 2000 }))
    await refusal(remote.streams.purge(logStream(HUB)))
    await refusal(remote.streams.delete(`KV_${ACCESS_BUCKET}`))
    const sess = `KV_${bucketName('sess', HUB)}`
    const subjects = (await hubJsm.streams.info(sess)).config.subjects
    await refusal(remote.streams.update(sess, { subjects: [...subjects!, 'rogue.>'] }))
    await Bun.sleep(1000)
    expect(await streamCount(hubJsm, logStream(HUB))).toBe(logBefore)
    expect((await hubJsm.streams.info(`KV_${ACCESS_BUCKET}`)).config.name).toBe(`KV_${ACCESS_BUCKET}`)
    expect((await hubJsm.streams.info(sess)).config.subjects).toEqual(subjects)
  }, 30_000)
})

describe.skipIf(!bin)('a primary whose own server enforces nothing', () => {
  let rig: Rig
  let rogue: NatsConnection, worker: NatsConnection
  let workerJsm: JetStreamManager
  const durable = 'drain'

  beforeAll(async () => {
    rig = await startRig()
    await stopServer(rig.leaf)
    await stopServer(rig.hub)
    const config = JSON.parse(readFileSync(rig.hub.conf, 'utf8'))
    for (const u of config.authorization.users) if (!u.allowed_connection_types.includes('LEAFNODE')) delete u.permissions
    writeNatsFiles(rig.hub.stateDir, { [SERVER_CONF]: JSON.stringify(config) })
    await startServer(rig.hub)
    await startServer(rig.leaf, true)
    rogue = await rig.connect(rig.hub, rig.keys.hubDaemon)
    worker = await rig.connect(rig.leaf, rig.keys.leafDaemon)
    workerJsm = await jetstreamManager(worker)
    const roguesJsm = await jetstreamManager(rogue)
    await roguesJsm.streams.add(logStreamConfig(HUB))
    await workerJsm.streams.add(logStreamConfig(LEAF))
    await workerJsm.streams.add(inStreamConfig(LEAF, HUB))
    await workerJsm.consumers.add(inStream(LEAF), { durable_name: durable, ack_policy: AckPolicy.Explicit, max_deliver: 5 })
    await jetstream(worker).publish(durableSubject(LEAF, LEAF, 'deliver'), 'self')
    await eventually('worker IN has its self-addressed message', async () => await streamCount(workerJsm, inStream(LEAF)) === 1)
  }, 60_000)

  afterAll(async () => {
    await Promise.allSettled([rogue?.close(), worker?.close()])
    await rig?.stop()
  })

  test('a push consumer the stripped primary aims at the worker\'s subjects writes nothing into its LOG', async () => {
    await (await new Kvm(worker).create(bucketName('sess', LEAF), { history: 1 })).put('k', 'worker')
    const before = await streamCount(workerJsm, logStream(LEAF))
    rogue.subscribe(durableSubject(LEAF, LEAF, 'event'), { callback: () => {} })
    await rogue.flush()
    const remote = await jetstreamManager(rogue, { domain: LEAF })
    expect(await refusal(remote.consumers.add(`KV_${bucketName('sess', LEAF)}`, { name: 'pusher', deliver_subject: durableSubject(LEAF, LEAF, 'event'), ack_policy: AckPolicy.None }))).toBe('allowed')
    await Bun.sleep(1500)
    expect(await streamCount(workerJsm, logStream(LEAF))).toBe(before)
  }, 30_000)

  test('control: the stripped primary still reaches the worker\'s IN', async () => {
    await jetstream(rogue).publish(durableSubject(HUB, LEAF, 'deliver'), 'legit')
    await eventually('worker IN sourced', async () => await streamCount(workerJsm, inStream(LEAF)) === 2)
  }, 30_000)

  test('the worker refuses forged worker messages, purges, drain changes and answers to its rpcs', async () => {
    const before = [await streamCount(workerJsm, logStream(LEAF)), await streamCount(workerJsm, inStream(LEAF))]
    const drainBefore = await workerJsm.consumers.info(inStream(LEAF), durable)
    rogue.publish(durableSubject(LEAF, LEAF, 'spawn'), 'forged')
    const remote = await jetstreamManager(rogue, { domain: LEAF })
    const api = (call: string) => `$JS.${LEAF}.API.CONSUMER.${call}.${inStream(LEAF)}.${durable}`
    await Promise.allSettled([
      remote.streams.purge(logStream(LEAF)),
      rogue.request(api('RESET'), JSON.stringify({ seq: 100 }), { timeout: 1000 }),
      rogue.request(api('MSG.NEXT'), JSON.stringify({ batch: 5, expires: 500_000_000 }), { timeout: 1000 }),
      remote.consumers.update(inStream(LEAF), durable, { max_deliver: 1, filter_subject: 'nothing' }),
      remote.consumers.delete(inStream(LEAF), durable),
    ])
    rogue.subscribe(rpcSubject(LEAF, 'spawn'), { callback: (e, m) => { if (!e) m.respond('forged-by-primary') } })
    await caughtUp(rogue, worker)
    await caughtUp(worker, rogue)
    expect(await refusal(worker.request(rpcSubject(LEAF, 'spawn'), '', { timeout: 2000 }))).toContain('no responders')
    expect([await streamCount(workerJsm, logStream(LEAF)), await streamCount(workerJsm, inStream(LEAF))]).toEqual(before)
    const drainAfter = await workerJsm.consumers.info(inStream(LEAF), durable)
    expect([drainAfter.num_pending, drainAfter.delivered.stream_seq, drainAfter.config.filter_subject, drainAfter.config.max_deliver])
      .toEqual([drainBefore.num_pending, drainBefore.delivered.stream_seq, drainBefore.config.filter_subject, drainBefore.config.max_deliver])
  }, 30_000)
})
