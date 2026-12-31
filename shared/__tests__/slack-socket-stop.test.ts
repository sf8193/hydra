import { test, expect, afterEach } from 'bun:test'
import { SocketModeClient } from '@slack/socket-mode'
import { neverConnectOnceStopped, onConnectionNotices } from '../slack-client.js'

// The pinned SDK's own client against a local stand-in for Slack: no token, nothing past 127.0.0.1.
type Ws = { data: { who: string }; send(m: string): void; close(): void }
const done: (() => void)[] = []
afterEach(() => { said.length = 0; for (const f of done.splice(0)) f() })

function fakeSlack() {
  const s = { asked: 0, hold: null as Promise<void> | null, holdUpgrade: null as Promise<void> | null, socks: [] as Ws[], opened: [] as string[] }
  const srv = Bun.serve<{ who: string }>({
    port: 0, hostname: '127.0.0.1',
    async fetch(req, server) {
      const u = new URL(req.url)
      if (u.pathname !== '/ws') { s.asked++; await s.hold; return Response.json({ ok: true, url: `ws://127.0.0.1:${server.port}/ws?who=${req.headers.get('x-who')}` }) }
      await s.holdUpgrade
      return server.upgrade(req, { data: { who: u.searchParams.get('who')! } }) ? undefined : new Response('no', { status: 400 })
    },
    websocket: {
      open(ws) { s.socks.push(ws as Ws); s.opened.push(ws.data.who); ws.send(JSON.stringify({ type: 'hello', num_connections: s.socks.length, connection_info: { app_id: 'A0' } })) },
      close(ws) { s.socks = s.socks.filter(x => x !== (ws as Ws)) },
      message() {},
    },
  })
  done.push(() => { void srv.stop(true) })
  const client = (who: string) => {
    const c = new SocketModeClient({ appToken: 'xapp-fake', clientPingTimeout: 60, logLevel: 'error' as never, logger: quiet, clientOptions: { slackApiUrl: `http://127.0.0.1:${srv.port}/api/`, headers: { 'x-who': who } } as never })
    neverConnectOnceStopped(c)
    done.push(() => { void c.disconnect().catch(() => {}) })
    return c
  }
  return { s, client }
}
/** What the SDK said, kept out of the test output. */
const said: string[] = []
const quiet = { debug(m: string) { said.push(m) }, info() {}, warn() {}, error() {}, setLevel() {}, getLevel: () => 'error', setName() {} } as never
const until = async (what: () => boolean) => { for (let i = 0; !what(); i++) { if (i > 400) throw new Error('never happened'); await Bun.sleep(5) } }

test('a client stopped while it asks Slack for a new URL never opens a socket, and the one that replaced it is alone', async () => {
  const { s, client } = fakeSlack()
  const old = client('old')
  await old.start()
  const gate = Promise.withResolvers<void>()
  s.hold = gate.promise
  s.socks[0].close()                 // dropped: the SDK reconnects by itself
  await until(() => s.asked === 2)   // and is now waiting for its URL
  void old.disconnect().catch(() => {})
  const fresh = client('new')
  const counts: number[] = []
  onConnectionNotices(fresh, { counted: n => counts.push(n), closing() {} })
  const up = fresh.start()
  gate.resolve()
  await up
  await until(() => said.some(l => l.includes('will not attempt reconnect'))) // the SDK has given the old client up for good
  expect(s.opened).toEqual(['old', 'new'])
  expect(s.socks.map(w => w.data.who)).toEqual(['new'])
  expect(counts).toEqual([1])
})

test('a client stopped while its socket is still opening ends with none', async () => {
  const { s, client } = fakeSlack()
  const c = client('old')
  const gate = Promise.withResolvers<void>()
  s.holdUpgrade = gate.promise
  const connecting = Promise.withResolvers<void>()
  c.on('connecting', () => connecting.resolve())
  void c.start().catch(() => {})
  await connecting.promise
  await Bun.sleep(30)
  const down = Promise.withResolvers<void>()
  c.on('disconnected', () => down.resolve())
  void c.disconnect().catch(() => {})
  await down.promise
  gate.resolve()
  await Bun.sleep(50) // room for the server to finish opening it, were the client still there
  expect(s.socks).toEqual([])
})

test('a client stopped just after its URL came, before its socket is made, ends with none', async () => {
  const { s, client } = fakeSlack()
  const c = client('old')
  c.on('authenticated', () => queueMicrotask(() => { void c.disconnect() }))
  void c.start().catch(() => {})
  await until(() => s.opened.length === 1)
  await until(() => s.socks.length === 0)
})

test('Slack closing a connection is told before the connection closes', async () => {
  const { s, client } = fakeSlack()
  const c = client('old')
  const order: string[] = []
  onConnectionNotices(c, { counted() {}, closing: () => order.push('closing') })
  c.on('close', () => order.push('close'))
  await c.start()
  s.socks[0].send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }))
  await until(() => order.includes('close'))
  expect(order).toEqual(['closing', 'close'])
})

test('a client that was not stopped still reconnects by itself', async () => {
  const { s, client } = fakeSlack()
  const c = client('old')
  await c.start()
  // Waits for the client, not the server's second socket: stopped before the hello, the SDK's own reconnect rejects with nobody to catch it.
  const again = Promise.withResolvers<void>()
  c.on('connected', () => again.resolve())
  s.socks[0].close()
  await again.promise
  expect(s.opened).toEqual(['old', 'old'])
  expect(s.socks).toHaveLength(1)
})

test('only a hello carries the count and the app\'s id, and only a disconnect frame says Slack is closing the connection', () => {
  let feed: (...a: unknown[]) => void = () => {}
  const counts: [number, string | undefined][] = []
  let closing = 0
  onConnectionNotices({ on: (_e, fn) => { feed = fn } }, { counted: (n, appId) => counts.push([n, appId]), closing: () => { closing++ } })
  feed(Buffer.from(JSON.stringify({ type: 'events_api', num_connections: 9, payload: { text: 'num_connections', type: 'disconnect' } })), false)
  expect(closing).toBe(0)
  feed(Buffer.from(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' })), false)
  expect(closing).toBe(1)
  feed(Buffer.from(JSON.stringify({ type: 'hello', num_connections: 3, connection_info: { app_id: 'A0ACME' } })), false)
  expect(counts).toEqual([[3, 'A0ACME']])
  feed(Buffer.from('{"type":"disconnect"'), false) // cut short: ignored, as the SDK ignores it
  expect(closing).toBe(1)
})
