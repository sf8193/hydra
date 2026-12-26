// Alerts to the operator's phone: what is said and when, who is sent to, and the bytes Apple gets.
import { expect, jest, test } from 'bun:test'
import { createECDH } from 'crypto'
import { mkdtempSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { decide, phoneFrom, startAlerts, type Told } from '../../app/web-alerts.js'
import type { BoardResponse } from '../../shared/web-api.js'
import { encrypt } from '../../shared/web-push.js'
import type { Waiting } from '../../web/tree.js'

const waits = (...asks: string[]): Waiting => ({ id: 's1', name: 'acorn', mark: 'you', asks, work: '' })
const said = (list: Waiting[], told: Told, at: number) => decide(list, told, at).send.map(a => a.body)

test('encrypts the worked example of RFC 8291 to the published bytes', () => {
  const sender = createECDH('prime256v1')
  sender.setPrivateKey(Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'))
  const body = encrypt('When I grow up, I want to be a watermelon', { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }, sender, Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'))
  expect(body.toString('base64url')).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN')
})

test('a question alerts once it has stood ten seconds: not again, not after a restart, not if it went first', () => {
  const first = decide([waits('ship it?')], {}, 0)
  expect([first.send, first.wakeAt]).toEqual([[], 10_000])
  const told = decide([waits('ship it?')], first.told, 10_000)
  expect(told.send.map(a => a.body)).toEqual(['ship it?'])
  for (const seen of Object.values(told.told)) seen.told = true
  const reread = JSON.parse(JSON.stringify(told.told)) as Told
  expect(said([waits('ship it?')], reread, 20_000)).toEqual([])
  expect(said([waits('ship it?', 'and this?')], decide([waits('ship it?', 'and this?')], reread, 20_000).told, 30_000)).toEqual(['and this?'])
  // Gone before it was said: it starts over.
  expect(said([waits('ship it?')], decide([], first.told, 5_000).told, 11_000)).toEqual([])
})

// The two minutes: after a restart a stuck dialog is off the board until it has been probed twice.
test('the same words are new after ten minutes away, not sooner', () => {
  const back = (away: number) => said([waits('Plan mode')], decide([], { 's1\nPlan mode\n0': { since: 0, told: true } }, 0).told, away + 10_000)
  const again = (away: number) => said([waits('Plan mode')], decide([waits('Plan mode')], decide([], { 's1\nPlan mode\n0': { since: 0, told: true } }, 0).told, away).told, away + 10_000)
  expect([back(120_000), again(120_000), again(599_000), again(600_000)]).toEqual([[], [], [], ['Plan mode']])
})

test('only Apple\'s push service is taken as an address', () => {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') }
  const taken = (endpoint: string) => typeof phoneFrom({ endpoint, keys }) !== 'string'
  expect(taken('https://web.push.apple.com/abc')).toBe(true)
  for (const bad of ['http://web.push.apple.com/a', 'https://push.apple.com.evil.example/a', 'https://evilpush.apple.com/a', 'https://127.0.0.1/a', 'https://web.push.apple.com:8443/a', 'https://me@web.push.apple.com/a']) expect([bad, taken(bad)]).toEqual([bad, false])
})

/** A phone subscribed to alerts, then a question that has stood long enough, sent into `answers`. */
async function rig(answers: number[], ...waitingAlready: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'alerts-'))
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const posts: string[] = [], sent: { redirect?: string; topic: string }[] = []
  let clock = 0, devices = ['100.0.0.1'], asks = waitingAlready, watching = '', heard = 0
  const board = async () => ({ starting: [], crashed: [], board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: { needs: asks.map(text => ({ text, since: 0 })) } } }) as unknown as BoardResponse
  const start = () => startAlerts({ file: join(dir, 'push.json'), board, devices: () => devices, machine: async () => 'box.ts.net', now: () => clock, onScreen: device => device === watching, lastHeard: () => heard,
    fetch: (async (url: string, init: RequestInit) => { posts.push(url); sent.push({ redirect: init.redirect, topic: (init.headers as Record<string, string>).Topic! }); return new Response('', { status: answers.shift() ?? 201 }) }) as unknown as typeof fetch })
  let alerts = start()
  const subscribe = (name: string, device: string) => alerts.subscribe({ endpoint: `https://web.push.apple.com/${name}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') } }, device)
  subscribe('a', '100.0.0.1')
  await alerts.look()
  return {
    join: subscribe,
    posts, sent,
    file: join(dir, 'push.json'),
    restart: async () => { alerts.stop(); alerts = start(); await alerts.look() },
    /** Time passes, and nobody asks it to look. */
    wait: async (ms: number) => { clock += ms; jest.advanceTimersByTime(ms); await new Promise(done => setImmediate(done)) },
    ask: async (...texts: string[]) => { asks = texts; await alerts.look() },
    later: async (ms: number) => { clock += ms; await alerts.look() },
    unlist: () => { devices = [] },
    watch: (device: string) => { watching = device },
    ping: () => { heard = clock },
    done: () => { alerts.stop(); rmSync(dir, { recursive: true }) },
  }
}

test('a device off the list gets nothing', async () => {
  const { posts, ask, later, join, unlist, done } = await rig([])
  join('unlisted', '100.0.0.2')
  await ask('q')
  await later(10_000)
  expect(posts).toEqual(['https://web.push.apple.com/a'])
  posts.length = 0
  await ask('another')
  unlist()
  await later(10_000)
  expect(posts).toEqual([])
  done()
})

test('a phone with the app on screen is not alerted, then or once it is put away; another phone is', async () => {
  const { posts, ask, later, watch, ping, done } = await rig([])
  watch('100.0.0.1')
  await ask('q')
  await later(10_000)
  await later(20_000)
  ping()
  watch('')
  await later(60_000)
  expect(posts).toEqual([])
  watch('100.0.0.2')
  await ask('q', 'another')
  await later(10_000)
  expect(posts).toHaveLength(1)
  done()
})

// Guards: a phone that dropped off the network with the app showing, whose stream still looks open.
test('a phone taken to be showing the app and never heard from again is alerted', async () => {
  const { posts, ask, later, watch, done } = await rig([])
  watch('100.0.0.1')
  await ask('q')
  await later(10_000)
  expect(posts).toEqual([])
  watch('')
  await later(45_000)
  expect(posts).toHaveLength(1)
  done()
})

test('a 410 forgets the phone', async () => {
  const { posts, ask, later, done } = await rig([410])
  await ask('q')
  await later(10_000)
  await ask('another')
  await later(10_000)
  expect(posts).toHaveLength(1)
  done()
})

test('a send that may pass is tried once more a minute later, and a refusal of ours is not', async () => {
  for (const [status, tries] of [[503, 2], [400, 1]] as const) {
    const { posts, ask, later, done } = await rig([status, status, status])
    await ask('q')
    await later(10_000)
    await later(30_000)
    expect(posts).toHaveLength(1)
    await later(30_000)
    await later(60_000)
    expect(posts).toHaveLength(tries)
    done()
  }
})

test('what was told stays told across a restart', async () => {
  const { posts, ask, later, restart, done } = await rig([])
  await ask('q')
  await later(10_000)
  await restart()
  await later(10_000)
  expect(posts).toHaveLength(1)
  done()
})

test('it looks again by itself when a question has stood long enough', async () => {
  jest.useFakeTimers()
  try {
    const { posts, ask, wait, done } = await rig([])
    await ask('q')
    await wait(10_000)
    expect(posts).toHaveLength(1)
    done()
  } finally { jest.useRealTimers() }
})

test('what already waits when the first phone joins stays quiet, and the file is the operator\'s only', async () => {
  const { posts, later, file, done } = await rig([], 'already waiting')
  await later(10_000)
  expect(posts).toEqual([])
  expect(statSync(file).mode & 0o777).toBe(0o600)
  done()
})

test('a later question never replaces an undelivered one, two worded alike are both said, and no redirect is followed', async () => {
  const { sent, ask, later, done } = await rig([])
  await ask('review')
  await later(10_000)
  await ask('review', 'review')
  await later(10_000)
  expect(sent.map(s => s.redirect)).toEqual(['manual', 'manual'])
  expect(sent[0]!.topic).not.toBe(sent[1]!.topic)
  done()
})
