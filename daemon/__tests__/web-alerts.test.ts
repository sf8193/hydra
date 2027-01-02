// Alerts to the operator's phone: what is said and when, who is sent to, and the bytes Apple gets.
import { expect, jest, test } from 'bun:test'
import { createDecipheriv, createECDH, hkdfSync, type ECDH } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { decide, phoneFrom, startAlerts, takeKeys, type Told } from '../../app/web-alerts.js'
import { setWebKey, webKey } from '../../cli/web-key.js'
import { saidAskId, type BoardNeed } from '../../shared/home-board.js'
import type { BoardResponse } from '../../shared/web-api.js'
import { encrypt, newVapidKeys } from '../../shared/web-push.js'
import type { AskLine, Waiting } from '../../shared/waiting.js'

const line = (text: string, need: Partial<BoardNeed> = {}, id = text): AskLine => ({ id, text, need: { text, since: 0, ...need } })
const waits = (...asks: string[]): Waiting => ({ id: 's1', name: 'acorn', mark: 'you', asks: asks.map(a => line(a)) })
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

// Guards: an ask its session rewords ringing the phone again.
test('an ask in other words is not told again', () => {
  const asked = (text: string): Waiting => ({ ...waits(), asks: [line(text, {}, 'a-1')] })
  const told = decide([asked('Pay it?')], decide([asked('Pay it?')], {}, 0).told, 10_000).told
  told['a-1']!.told = true
  expect(said([asked('Pay the wire?')], decide([asked('Pay the wire?')], told, 20_000).told, 40_000)).toEqual([])
})

// The two minutes: after a restart a stuck dialog is off the board until it has been probed twice.
test('the same words are new after ten minutes away, not sooner', () => {
  const back = (away: number) => said([waits('Plan mode')], decide([], { 'Plan mode': { since: 0, told: true } }, 0).told, away + 10_000)
  const again = (away: number) => said([waits('Plan mode')], decide([waits('Plan mode')], decide([], { 'Plan mode': { since: 0, told: true } }, 0).told, away).told, away + 10_000)
  expect([back(120_000), again(120_000), again(599_000), again(600_000)]).toEqual([[], [], [], ['Plan mode']])
})

test('only Apple\'s push service and Google\'s are taken as an address', () => {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') }
  const taken = (endpoint: string) => typeof phoneFrom({ endpoint, keys }) !== 'string'
  for (const good of ['https://web.push.apple.com/abc', 'https://fcm.googleapis.com/fcm/send/abc']) expect([good, taken(good)]).toEqual([good, true])
  for (const bad of ['http://web.push.apple.com/a', 'https://push.apple.com.evil.example/a', 'https://evilpush.apple.com/a', 'https://127.0.0.1/a', 'https://web.push.apple.com:8443/a', 'https://me@web.push.apple.com/a', 'https://fcm.googleapis.com.evil.example/a', 'https://storage.googleapis.com/a', 'http://fcm.googleapis.com/a']) expect([bad, taken(bad)]).toEqual([bad, false])
})

/** What the phone reads of a push: `encrypt` undone. */
function read(body: Uint8Array, phone: ECDH): string {
  const b = Buffer.from(body), salt = b.subarray(0, 16), sender = b.subarray(21, 21 + b[20]!), sealed = b.subarray(21 + b[20]!)
  const derive = (ikm: Buffer, salt: Buffer, info: Buffer | string, n: number) => Buffer.from(hkdfSync('sha256', ikm, salt, info, n))
  const ikm = derive(phone.computeSecret(sender), Buffer.alloc(16), Buffer.concat([Buffer.from('WebPush: info\0'), phone.getPublicKey(), sender]), 32)
  const open = createDecipheriv('aes-128-gcm', derive(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), derive(ikm, salt, 'Content-Encoding: nonce\0', 12))
  open.setAuthTag(sealed.subarray(-16))
  return Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]).subarray(0, -1).toString()
}

/** A phone subscribed to alerts, then a question that has stood long enough, sent into `answers`. */
async function rig(answers: number[], ...waitingAlready: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'alerts-'))
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const posts: string[] = [], sent: { redirect?: string; topic: string; said: string }[] = []
  let name = 'hydra', clock = 0, pages = ['https://home.ts.net'], devices = ['100.0.0.1'], asks = waitingAlready, watching = '', heard = 0
  const board = async () => ({ starting: [], crashed: [], threads: {}, board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: { needs: asks.map((text, i) => ({ text, since: 0, askId: `${text} ${i}` })) } } }) as unknown as BoardResponse
  const start = () => startAlerts({ label: () => name, file: join(dir, 'push.json'), board, devices: () => devices, machine: async () => 'box.ts.net', pages: () => pages, now: () => clock, onScreen: device => device === watching, lastHeard: () => heard,
    fetch: (async (url: string, init: RequestInit) => { posts.push(url); sent.push({ redirect: init.redirect, topic: (init.headers as Record<string, string>).Topic!, said: read(init.body as Uint8Array, ecdh) }); return new Response('', { status: answers.shift() ?? 201 }) }) as unknown as typeof fetch })
  let alerts = start()
  const subscribe = (name: string, device: string, page?: string, about = {}) => alerts.subscribe({ ...about, endpoint: `https://web.push.apple.com/${name}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') } }, device, page)
  subscribe('a', '100.0.0.1')
  await alerts.look()
  return {
    join: subscribe,
    posts, sent,
    rename: (to: string) => { name = to },
    file: join(dir, 'push.json'),
    restart: async () => { alerts.stop(); alerts = start(); await alerts.look() },
    /** Time passes, and nobody asks it to look. */
    wait: async (ms: number) => { clock += ms; jest.advanceTimersByTime(ms); await new Promise(done => setImmediate(done)) },
    ask: async (...texts: string[]) => { asks = texts; await alerts.look() },
    later: async (ms: number) => { clock += ms; await alerts.look() },
    sendTest: (device: string) => alerts.test(device),
    unlist: () => { devices = [] },
    unlistPage: () => { pages = [] },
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

test('a 404 or a 410 forgets the phone', async () => {
  for (const status of [404, 410]) {
    const { posts, ask, later, done } = await rig([status])
    await later(60_000)
    await ask('q')
    await later(10_000)
    await ask('another')
    await later(10_000)
    expect([status, posts.length]).toEqual([status, 1])
    done()
  }
})

// Guards: the test alert titled with a fixed name, not the one this hydra is called.
test('the test alert is titled with the name this hydra is called', async () => {
  const { sent, rename, sendTest, done } = await rig([201])
  rename('Russell')
  expect(await sendTest('100.0.0.1')).toBeUndefined()
  expect(JSON.parse(sent.at(-1)!.said).notification.title).toBe('Russell')
  done()
})

// Guards: Google calling a subscription expired for its first seconds, and the phone just turned on being forgotten for it.
test('a 410 in the first minute is tried again, and opening the app does not start that minute over', async () => {
  const { posts, ask, later, sendTest, done } = await rig([410, 410])
  expect(await sendTest('100.0.0.1')).toContain('try again in a minute')
  await ask('q')
  await later(10_000)
  expect(posts).toHaveLength(2)
  await later(60_000)
  expect(posts).toHaveLength(3)
  done()
  // Off and on again is a new subscription, with a minute of its own.
  const renewed = await rig([410])
  await renewed.later(60_000)
  renewed.join('b', '100.0.0.1')
  expect(await renewed.sendTest('100.0.0.1')).toContain('try again in a minute')
  renewed.done()
  const old = await rig([410])
  await old.later(60_000)
  old.join('a', '100.0.0.1')
  expect(await old.sendTest('100.0.0.1')).toContain('turn alerts off')
  expect(await old.sendTest('100.0.0.1')).toContain('not on for this phone')
  old.done()
  // One kept by a hydra from before this was noted is no new one.
  const kept = await rig([410])
  writeFileSync(kept.file, JSON.stringify(JSON.parse(readFileSync(kept.file, 'utf8')), (key, value) => key === 'since' ? undefined : value))
  await kept.restart()
  kept.join('a', '100.0.0.1')
  expect(await kept.sendTest('100.0.0.1')).toContain('turn alerts off')
  kept.done()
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

// Guards: an update ringing the phone again for all that waited before it, whose words named it then.
test('what was told by its words is not told again by its id', async () => {
  const { posts, ask, later, restart, file, done } = await rig([])
  await ask('q')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  delete state.byAsk
  writeFileSync(file, JSON.stringify({ ...state, told: { 's1\nq\n0': { since: 0, told: true } } }))
  await restart()
  await later(10_000)
  expect(posts).toHaveLength(0)
  await ask('q', 'new')
  await later(10_000)
  expect(posts).toHaveLength(1)
  done()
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
  // Yet one banner: a chat's later alert takes its place.
  expect(sent.map(s => JSON.parse(s.said).notification.tag)).toEqual(['hydra::review', 'hydra::review'])
  done()
})

// Guards: a tap opening an address the subscription made up, or a page since taken off the list; and an alert that does not say which hydra it is from.
test('an alert for another hydra\'s page says whose it is and opens there, by the page the door read and never the body\'s', async () => {
  const r = await rig([])
  try {
    r.join('a', '100.0.0.1', 'https://home.ts.net', { as: 'Work', elsewhere: 2, page: 'https://evil.example' })
    await r.ask('Ship it?')
    await r.later(10_000)
    expect(JSON.parse(r.sent.at(-1)!.said).notification).toMatchObject({ navigate: 'https://home.ts.net/#/at/Work/turn', app_badge: '3' })
    expect(JSON.parse(r.sent.at(-1)!.said).notification.title).toStartWith('Work: ')
    r.join('a', '100.0.0.1', undefined, { as: '<b>', page: 'https://evil.example' })
    await r.ask('And now?')
    await r.later(10_000)
    expect(JSON.parse(r.sent.at(-1)!.said).notification.navigate).toBe('https://box.ts.net/#/turn')
    const before = r.sent.length
    r.join('a', '100.0.0.1', 'https://home.ts.net', { as: 'Work' })
    r.unlistPage()
    await r.ask('Once more?')
    await r.later(10_000)
    expect(r.sent.length).toBe(before)
  } finally { r.done() }
})

// Guards: a hydra left signing with a key the phone never agreed to, or a half-copied key taken.
test('a key piped from another hydra is taken whole or not at all, and drops the phones of the old one', async () => {
  const from = mkdtempSync(join(tmpdir(), 'key-')), to = mkdtempSync(join(tmpdir(), 'key-'))
  const file = (dir: string) => join(dir, 'web-push.json')
  takeKeys(file(from), newVapidKeys())
  takeKeys(file(to), newVapidKeys())
  writeFileSync(file(to), JSON.stringify({ ...JSON.parse(readFileSync(file(to), 'utf8')), phones: [{ device: 'x' }] }))
  const said: string[] = [], set = (text: string) => setWebKey(to, text, line => said.push(line))
  const key = webKey(from)!
  expect(await set(JSON.stringify({ ...JSON.parse(key), publicKey: JSON.parse(webKey(to)!).publicKey }))).toBe(false)
  expect(await set(key)).toBe(true)
  expect(said.at(-1)).toContain('1 phone')
  expect([webKey(to), JSON.parse(readFileSync(file(to), 'utf8')).phones, statSync(file(to)).mode & 0o777]).toEqual([key, [], 0o600])
})

// Guards: a question put off until morning never alerted, when the phone joined after it was put off and nothing else changed.
test('a question put off when the phone joins is alerted when it comes back, with nothing else to prompt a look', async () => {
  jest.useFakeTimers()
  try {
    const dir = mkdtempSync(join(tmpdir(), 'alerts-'))
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    let clock = 0
    const posts: string[] = []
    const board = async () => ({ starting: [], crashed: [], own: ['s1'], threads: { s1: 'web-1' }, ...(clock < 50_000 && { quiet: { snoozedUntil: { [saidAskId('s1', 'q')]: 50_000 }, mutedThreads: {} } }),
      board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: { needs: [{ text: 'q', since: 0, session: { sessionId: 's1', name: 'acorn', url: '' } }] } } }) as unknown as BoardResponse
    const alerts = startAlerts({ label: () => 'hydra', file: join(dir, 'push.json'), board, devices: () => ['100.0.0.1'], machine: async () => 'box.ts.net', pages: () => [], onScreen: () => false, lastHeard: () => 0, now: () => clock,
      fetch: (async (url: string) => { posts.push(url); return new Response('', { status: 201 }) }) as unknown as typeof fetch })
    alerts.subscribe({ endpoint: 'https://web.push.apple.com/a', keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') } }, '100.0.0.1')
    // Its own quiet read, and no second look to set the timer for it.
    await new Promise(done => setImmediate(done))
    for (const ms of [50_000, 10_000]) { clock += ms; jest.advanceTimersByTime(ms); await new Promise(done => setImmediate(done)) }
    expect(posts).toHaveLength(1)
    alerts.stop()
    rmSync(dir, { recursive: true })
  } finally { jest.useRealTimers() }
})

// Guards: a plain reminder sounding as urgent as a decision, or a card, merge or stuck session losing its urgency.
test('a plain reminder is a low-urgency alert that opens its chat; a card, a merge and a stuck session stay urgent', () => {
  const act = { verb: 'review', via: 'pr' } as const
  const w: Waiting = { ...waits(), asks: [line('PR #1', { act }), line('look')] }
  const alert = (of: Waiting, call: boolean, thread?: string) => {
    const { keys, id, ...said } = decide([of], decide([of], {}, 0).told, 10_000, undefined, () => ({ thread, call })).send[0]!
    return said
  }
  expect(alert(w, false, 'web/1')).toEqual({ title: 'acorn · Reminder', body: 'Review PR: PR #1 · look', urgency: 'low', screen: '/s/web%2F1', chat: 'web/1' })
  expect(alert(w, false)).toMatchObject({ urgency: 'low', screen: '/turn' })
  const urgent = { title: 'acorn', body: 'PR #1 · look', urgency: 'high' as const, screen: '/turn', chat: 'web/1' }
  expect(alert(w, true, 'web/1')).toEqual(urgent)
  expect(alert(w, true).chat).toBe('s1')
  expect(alert({ ...w, mark: 'stuck' }, false, 'web/1')).toEqual(urgent)
  // Another chat's card filed under this session's item: its own chat has none.
  expect(alert({ ...w, asks: [line('PR #1', { act, cards: ['d1'] }), line('look')] }, false, 'web/1')).toEqual(urgent)
  // A filed card already told does not make the next reminder urgent.
  const filed = { ...w, asks: [line('PR #1', { act, cards: ['d1'] })] }
  const told = decide([filed], decide([filed], {}, 0).told, 10_000).told
  for (const seen of Object.values(told)) seen.told = true
  const both = { ...filed, asks: [...filed.asks, line('look')] }
  expect(decide([both], decide([both], told, 20_000).told, 30_000).send).toMatchObject([{ body: 'look', urgency: 'low' }])
  // Worded alike, each keeps its own act.
  const twice = { ...waits(), asks: [line('go', { act }, 'a-1'), line('go', { act: { verb: 'send', via: 'slack' } }, 'a-2')] }
  expect(alert(twice, false)).toMatchObject({ body: 'Review PR: go · Send Slack: go' })
})

// Guards: the sender dropping what was decided (header, chat address for another hydra's page), a silent reminder, or a card or merge
// on the board not being seen; and new dedup keys telling everything again after an upgrade.
test('a reminder is sent low and opens its chat, also on another page; with a card or a merge it is urgent', async () => {
  for (const over of [{}, { cards: { 'web-1': [{}] } }, { asks: [{ prUrl: 'u', threadId: 'web-1' }] }]) {
    const dir = mkdtempSync(join(tmpdir(), 'alerts-'))
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    let clock = 0, asked = false, got: { urgency: string; said: string } | undefined
    const board = async () => ({ starting: [], crashed: [], own: ['s1'], threads: { s1: 'web-1' }, ...over,
      board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: { needs: asked ? [{ text: 'q', since: 0, session: { sessionId: 's1', name: 'acorn', url: '' } }] : [] } } }) as unknown as BoardResponse
    const file = join(dir, 'push.json')
    const alerts = startAlerts({ label: () => 'hydra', file, board, devices: () => ['100.0.0.1'], machine: async () => 'box.ts.net', pages: () => ['https://home.ts.net'], onScreen: () => false, lastHeard: () => 0, now: () => clock,
      fetch: (async (_: string, init: RequestInit) => { got = { urgency: (init.headers as Record<string, string>).Urgency!, said: read(init.body as Uint8Array, ecdh) }; return new Response('', { status: 201 }) }) as unknown as typeof fetch })
    alerts.subscribe({ as: 'Work', endpoint: 'https://web.push.apple.com/a', keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') } }, '100.0.0.1', 'https://home.ts.net')
    // What already waits when a phone joins stays quiet.
    await alerts.look()
    asked = true
    await alerts.look()
    clock = 10_000
    await alerts.look()
    const { title, navigate, silent, tag } = JSON.parse(got!.said).notification
    expect(tag).toBe('hydra:Work:web-1')
    expect([got!.urgency, title, navigate, silent]).toEqual('cards' in over || 'asks' in over
      ? ['high', 'Work: acorn', 'https://home.ts.net/#/at/Work/turn', undefined]
      : ['low', 'Work: acorn · Reminder', 'https://home.ts.net/#/at/Work/s/web-1', undefined])
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).told)).toEqual([saidAskId('s1', 'q')])
    alerts.stop()
    rmSync(dir, { recursive: true })
  }
})
