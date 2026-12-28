// The web server's two doors: this Mac's, and the one Tailscale Serve forwards to, where every request is from another device.
import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { createECDH } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { WebGateway } from '../../gateways/web.js'
import type { BoardResponse } from '../../shared/web-api.js'
import { keep } from '../../infra/web-files.js'
import { exposed, forwardsTo } from '../../infra/tailscale.js'
import './arm-gate.js'

const NAME = 'mac.tail1.ts.net', LOGIN = 'sam@example.com'
const PHONE = '100.64.0.7'
/** The page of another hydra, which this one answers. */
const OTHER = 'https://home.tail1.ts.net'
const theirs = { host: NAME, 'tailscale-user-login': LOGIN, 'x-forwarded-for': PHONE }
const stops: (() => void)[] = []
afterEach(() => { for (const stop of stops.splice(0)) stop() })

function serve(machine: () => Promise<string | undefined> = async () => NAME, listed: string[] = [PHONE]) {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const server = startWebServer(web.page, 0, '<p>app</p>', { ...liveDeps, takes: () => true, isThreadId: () => true, spawn: async () => ({ threadId: 't' }) }, { port: 0, login: () => LOGIN, devices: () => listed, machine, pages: () => [OTHER], hydras: {} })
  stops.push(server.stop)
  const ask = async (door: 'local' | 'remote', path: string, headers: Record<string, string>, write = false) => {
    const res = await fetch(`http://127.0.0.1:${door === 'local' ? server.port : server.remotePort}${path}`, { headers: { ...(write && { 'content-type': 'application/json' }), ...headers }, ...(write && { method: 'POST', body: JSON.stringify({ key: 'k', topic: 'go' }) }) })
    const status = res.status
    if (path === '/api/events') await res.body?.cancel()
    return status
  }
  /** The page, a read, the event stream and a write. */
  const all = async (door: 'local' | 'remote', headers: Record<string, string>) =>
    [await ask(door, '/', headers), await ask(door, '/api/ended', headers), await ask(door, '/api/events', headers), await ask(door, '/api/sessions', headers, true)]
  return { ask, all, at: `http://127.0.0.1:${server.remotePort}` }
}

// Guards: another device on the network reaching the page, by another login, none, or a name it chose to send.
test('the remote door passes only this machine\'s name with the operator\'s login, on the page, reads, writes and events', async () => {
  const { all, ask } = serve()
  expect(await all('remote', theirs)).toEqual([200, 200, 200, 200])
  expect(await all('remote', { ...theirs, 'tailscale-user-login': 'other@example.com' })).toEqual([403, 403, 403, 403])
  expect(await all('remote', { host: NAME, 'x-forwarded-for': PHONE })).toEqual([403, 403, 403, 403])
  expect(await all('remote', { ...theirs, host: 'box.tail1.ts.net' })).toEqual([403, 403, 403, 403])
  // A forged Host: localhost is no way in, the right login included.
  expect(await all('remote', { ...theirs, host: 'localhost' })).toEqual([403, 403, 403, 403])
  expect(await ask('remote', '/api/sessions', { ...theirs, origin: 'https://evil.example' }, true)).toBe(403)
  expect(await ask('remote', '/api/sessions', { ...theirs, origin: `https://${NAME}` }, true)).toBe(200)
})

// Guards: a name for this machine being refused, or a hostile page's own name, pointed at 127.0.0.1, passing as one.
test('this machine\'s own door answers localhost and any name under it, and no other', async () => {
  const { all, ask } = serve()
  for (const host of ['localhost', 'hydra.localhost:7433', 'Hydra.Localhost', '127.0.0.1']) expect(await all('local', { host })).toEqual([200, 200, 200, 200])
  for (const host of ['localhost.evil.example', 'evillocalhost', 'hydra.localhost.evil.example']) expect(await all('local', { host })).toEqual([403, 403, 403, 403])
  // One name's page is no other's: each writes only to its own.
  expect(await ask('local', '/api/sessions', { host: 'hydra.localhost', origin: 'http://hydra.localhost' }, true)).toBe(200)
  expect(await ask('local', '/api/sessions', { host: 'hydra.localhost', origin: 'http://other.localhost' }, true)).toBe(403)
  expect(await all('remote', { ...theirs, host: 'hydra.localhost' })).toEqual([403, 403, 403, 403])
})

// Guards: another of the operator's own devices, or a request naming no one address, getting in.
test('the remote door passes a listed device only: one address, on the list', async () => {
  const { all } = serve()
  for (const from of ['100.64.0.8', `${PHONE}, 100.64.0.8`, `100.64.0.8, ${PHONE}`, '']) expect(await all('remote', { ...theirs, 'x-forwarded-for': from })).toEqual([403, 403, 403, 403])
  expect(await serve(undefined, []).all('remote', theirs)).toEqual([403, 403, 403, 403])
})

// Guards: a refused device filling the log, or leaving no trace of who it was.
test('a refused device is logged with its address and why, once a minute', async () => {
  const { ask } = serve()
  const written = spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const from = { ...theirs, 'x-forwarded-for': '100.64.0.99' }
    for (let i = 0; i < 3; i++) await ask('remote', '/api/ended', from)
    expect(written.mock.calls.map(c => String(c[0])).filter(l => l.includes('refused'))).toEqual(['daemon: web: refused 100.64.0.99: this device is not on the list\n'])
  } finally { written.mockRestore() }
})

// Guards: this Mac's door taking a network name, which asks it for no login.
test('this Mac\'s door passes localhost only, with no login asked', async () => {
  const { all } = serve()
  expect(await all('local', {})).toEqual([200, 200, 200, 200])
  expect(await all('local', theirs)).toEqual([403, 403, 403, 403])
})

// Guards: a machine name Tailscale has not given letting anyone in, or locking the phone out until a restart.
test('while the machine\'s name can\'t be read every remote request is refused, and it is asked again', async () => {
  let name: string | undefined
  const { ask } = serve(async () => name)
  expect(await ask('remote', '/api/ended', theirs)).toBe(503)
  name = NAME
  expect(await ask('remote', '/api/ended', theirs)).toBe(200)
})

// Guards: Serve pointed at this Mac's own door, which asks no login, letting another device in with a forged Host.
test('this Mac\'s door refuses anything Serve forwarded, whatever Host it carries', async () => {
  const { all } = serve()
  expect(await all('local', { 'x-forwarded-for': PHONE })).toEqual([403, 403, 403, 403])
  expect(await all('local', { 'tailscale-headers-info': 'x' })).toEqual([403, 403, 403, 403])
})

// Guards: Serve pointed at this Mac's own door, or Funnel on, going unsaid.
test('serving this Mac\'s door, or funnel on the web app, is said loudly', () => {
  const to = (port: number, funnel = false) => JSON.stringify({ Web: { 'mac:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } }, ...(funnel && { AllowFunnel: { 'mac:443': true } }) })
  expect(exposed(to(7434), 7433, 7434)).toEqual([])
  expect(exposed(to(74330), 7433, 7434)).toEqual([])
  expect(exposed(to(7433), 7433, 7434)[0]).toContain('own door')
  expect(exposed(to(7434, true), 7433, 7434)[0]).toContain('Funnel is ON')
  // A raw forward carries forged headers to either port, and is not Serve being set up.
  for (const port of [7433, 7434]) {
    const raw = JSON.stringify({ Foreground: { x: { TCP: { 10000: { TCPForward: `localhost:${port}` } } } } })
    expect([exposed(raw, 7433, 7434)[0]?.includes('raw TCP'), forwardsTo(raw, port)]).toEqual([true, false])
  }
})

// Guards: the second door decided before hydra.toml is read, so it never opens.
test('the daemon starts the web server after it loads hydra.toml', () => {
  const daemon = readFileSync(new URL('../../daemon.ts', import.meta.url), 'utf8')
  const at = (text: string) => daemon.indexOf(text)
  expect(at('startWebServer(gateway.page')).toBeGreaterThan(at('startHydraConfig({'))
  // And nothing pauses boot between the gateway's start and the server's: the page is built before, and the server not awaited.
  expect(at('await buildPage()')).toBeLessThan(at('void startGateway('))
  expect(daemon.slice(at('void startGateway('), at('startWebServer(gateway.page'))).not.toMatch(/^  (const .* = )?await /m)
})

// Guards: a request with no usable Host answered with an error instead of being refused.
test('a request whose Host leaves no address is refused', async () => {
  const { ask } = serve()
  expect([await ask('local', '/api/ended', { host: 'a b' }), await ask('remote', '/api/ended', { ...theirs, host: 'a b' })]).toEqual([403, 403])
})

// Guards: a device taken off the list still reading every chat over the stream it had open.
test('an open event stream is closed at the next event once its device leaves the list', async () => {
  const listed = [PHONE]
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const server = startWebServer(web.page, 0, '', liveDeps, { port: 0, login: () => LOGIN, devices: () => listed, machine: async () => NAME, pages: () => [], hydras: {} })
  stops.push(server.stop)
  const reader = (await fetch(`http://127.0.0.1:${server.remotePort}/api/events`, { headers: theirs })).body!.getReader()
  await reader.read()
  listed.length = 0
  await web.publishHomeTab()
  expect((await reader.read()).done).toBe(true)
})

// Guards: this Mac's page registering for alerts by accident: the phone's address is the request's. A process here can still forge one, as above.
test('alerts are turned on through the remote door only', async () => {
  const { ask } = serve()
  expect(await ask('local', '/api/push', {}, true)).toBe(403)
  // Past the door, and refused for what it sent.
  expect(await ask('remote', '/api/push', theirs, true)).toBe(400)
})

// Guards: alerts that only work while a page is open. A board change is the one thing that calls for a look.
test('a board change makes the server look for something to alert, with no page open', async () => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const file = join(mkdtempSync(join(tmpdir(), 'alerts-')), 'push.json')
  let reads = 0
  // Nothing waits on this board, so nothing is ever sent.
  const board = async () => { reads++; return { starting: [], crashed: [], board: { sessions: [], recent: [], longIdle: [], more: 0 } } as unknown as BoardResponse }
  const server = startWebServer(web.page, 0, '', { ...liveDeps, board, alertsFile: file }, { port: 0, login: () => LOGIN, devices: () => [PHONE], machine: async () => NAME, pages: () => [], hydras: {} })
  stops.push(server.stop)
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const sub = { endpoint: 'https://web.push.apple.com/a', keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') } }
  const res = await fetch(`http://127.0.0.1:${server.remotePort}/api/push`, { method: 'POST', headers: { ...theirs, 'content-type': 'application/json' }, body: JSON.stringify(sub) })
  expect(res.status).toBe(200)
  await Bun.sleep(20)
  const before = reads
  await web.publishHomeTab()
  await Bun.sleep(20)
  // Once for alerts, and once to note the merges asked (app/web-merge-heads.ts).
  expect(reads).toBe(before + 2)
})

// Guards: another website reading or writing through the operator's phone, a listed page getting a device in that is not on the list, and a page
// that cannot tell a refusal from a hydra that is asleep.
test('another hydra\'s page is answered by name on a read, a write, the stream and the browser\'s question before one; any other site is not', async () => {
  const { at } = serve()
  const asked = async (from: Record<string, string>) => Promise.all([['GET', '/api/ended'], ['POST', '/api/sessions'], ['GET', '/api/events'], ['OPTIONS', '/api/sessions']].map(async ([method, path]) => {
    const res = await fetch(at + path, { method, headers: { ...from, ...(method === 'POST' && { 'content-type': 'application/json' }) }, ...(method === 'POST' && { body: JSON.stringify({ key: 'k', topic: 'go' }) }) })
    void res.body?.cancel()
    return [res.status, res.headers.get('access-control-allow-origin')]
  }))
  expect(await asked({ ...theirs, origin: OTHER })).toEqual([[200, OTHER], [200, OTHER], [200, OTHER], [204, OTHER]])
  for (const origin of ['https://evil.example', `${OTHER}.evil.example`, 'http://home.tail1.ts.net', 'null']) expect(await asked({ ...theirs, origin })).toEqual(Array(4).fill([403, null]))
  expect(await asked({ ...theirs, 'x-forwarded-for': '100.64.0.8', origin: OTHER })).toEqual(Array(4).fill([403, OTHER]))
})

// Guards: a device taken off the list keeping the board it had read, and a listed phone cleared because Tailscale was slow to answer.
test('a refused device gets the page that clears what it keeps; an unread machine name does not', async () => {
  const page = async (devices: string[], machine: () => Promise<string | undefined>) => {
    const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
    const server = startWebServer(web.page, 0, '<p>app</p>', liveDeps, { port: 0, login: () => LOGIN, devices: () => devices, machine, pages: () => [], hydras: {} })
    stops.push(server.stop)
    const res = await fetch(`http://127.0.0.1:${server.remotePort}/`, { headers: theirs })
    return [res.status, (await res.text()).includes("hydra(@.*)?")]
  }
  expect(await page([], async () => NAME)).toEqual([403, true])
  expect(await page([PHONE], async () => undefined)).toEqual([503, false])
})

// Guards: a phone taken off the list keeping what it had read, since the open app clears it only on `off`, and an app that cannot read why.
test('a refused read says the device is off, as data and not as a page', async () => {
  const res = await fetch(`${serve(undefined, []).at}/api/ended`, { headers: theirs })
  expect(await res.json()).toEqual({ error: 'this device is not on the list', off: true })
})

// Guards: a question seen on screen alerting after all, one of the hydra behind the one on screen being called told though nobody saw it, and a page no longer listed still reading.
test('an open app that shows another hydra is still alerted by this one, and its stream ends once its page is off the list', async () => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const file = join(mkdtempSync(join(tmpdir(), 'alerts-')), 'push.json'), real = globalThis.fetch
  const pages = [OTHER], ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  let needs: object[] = [], pushes = 0
  const posted = spyOn(globalThis, 'fetch').mockImplementation(((url: string, init: RequestInit) => String(url).includes('push.apple.com') ? (pushes++, Promise.resolve(new Response('', { status: 201 }))) : real(url, init)) as unknown as typeof fetch)
  try {
    const board = async () => ({ starting: [], crashed: [], board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: { needs } } }) as unknown as BoardResponse
    const server = startWebServer(web.page, 0, '', { ...liveDeps, board, alertsFile: file }, { port: 0, login: () => LOGIN, devices: () => [PHONE], machine: async () => NAME, pages: () => pages, hydras: {} })
    stops.push(server.stop)
    const ask = (path: string, init: RequestInit = {}) => real(`http://127.0.0.1:${server.remotePort}${path}`, { ...init, headers: { ...theirs, origin: OTHER, 'content-type': 'application/json' } })
    await ask('/api/push', { method: 'POST', body: JSON.stringify({ endpoint: 'https://web.push.apple.com/a', keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16).toString('base64url') } }) })
    await Bun.sleep(20)
    const reader = (await ask('/api/events')).body!.getReader()
    await reader.read()
    /** A question stands long enough. */
    const asked = async (text: string) => {
      needs = [{ text, since: 0 }]
      await web.publishHomeTab()
      await Bun.sleep(20)
      setSystemTime(new Date(Date.now() + 11_000))
      await web.publishHomeTab()
      await Bun.sleep(20)
      return pushes
    }
    // Held back, and then the app opens again on another hydra: this one is asked for the page first, and nobody saw the question here.
    expect(await asked('Seen by nobody?')).toBe(0)
    setSystemTime(new Date(Date.now() + 1000))
    await ask('/')
    setSystemTime(new Date(Date.now() + 46_000))
    await web.publishHomeTab()
    await Bun.sleep(20)
    expect(pushes).toBe(1)
    pushes = 0
    await ask('/api/here')
    expect(await asked('Ship it?')).toBe(0)
    // Read there, and the app put away before it says again that it is on screen.
    setSystemTime(new Date(Date.now() + 1000))
    await ask('/api/board')
    setSystemTime(new Date(Date.now() + 46_000))
    await web.publishHomeTab()
    await Bun.sleep(20)
    expect(pushes).toBe(0)
    // The switch is used: the app stays on screen, with this hydra behind.
    await ask('/api/here?behind')
    expect(await asked('And this?')).toBe(1)
    pages.length = 0
    await web.publishHomeTab()
    let last = await reader.read()
    for (let i = 0; i < 9 && !last.done; i++) last = await reader.read()
    expect(last.done).toBe(true)
  } finally { setSystemTime(); posted.mockRestore() }
})

// Guards: Preview blank on a phone, whose page comes by another address than this Mac's, or in another hydra's page; and a framed page's write let in.
test('a phone\'s page may frame previews at the address it came from, and another hydra\'s page may frame this one\'s', async () => {
  const { at, ask } = serve()
  const policy = async (path: string) => (await fetch(at + path, { headers: theirs })).headers.get('content-security-policy')
  expect(await policy('/')).toBe(`frame-ancestors 'none'; frame-src https://${NAME}/preview/`)
  const thread = 'web-00000000-0000-4000-8000-0000000000d1'
  const dir = mkdtempSync(join(tmpdir(), 'hydra-doors-')); writeFileSync(join(dir, 'mock.html'), '<p>mock')
  keep(thread, 'm1', [join(dir, 'mock.html')])
  rmSync(dir, { recursive: true })
  expect(await policy(`/preview/${thread}/m1/0`)).toContain(`frame-ancestors 'self' ${OTHER}`)
  expect(await ask('remote', '/api/sessions', { ...theirs, origin: 'null' }, true)).toBe(403)
})

test('every message says whether a phone or a computer sent it', async () => {
  const thread = 'web-00000000-0000-4000-8000-000000000001', dir = mkdtempSync(join(tmpdir(), 'web-from-'))
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const heard: unknown[] = []
  web.onMessage(async msg => { heard.push([msg.content.split('\n').at(-1), msg.sentFrom]) })
  let threads: Record<string, string> = {}
  const server = startWebServer(web.page, 0, '<p>app</p>', {
    ...liveDeps, sentFile: join(dir, 'sent.json'), takes: () => true, isThreadId: () => true, revive: async () => undefined, settled: () => false,
    running: () => [{ name: 'main', thread }],
    board: async () => ({ board: { sessions: [], recent: [] }, threads, own: ['s1'], crashed: [], starting: [], mainThread: thread }) as unknown as BoardResponse,
    act: async (to, act, _user, { say }) => { if (act.kind === 'merge') await say(to, `merge ${act.need}`, act.need); return undefined },
  })
  stops.push(server.stop, () => rmSync(dir, { recursive: true }))
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'
  const chrome = (on: string, mobile = '') => `Mozilla/5.0 (${on}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0${mobile} Safari/537.36`
  const mac = chrome('Macintosh; Intel Mac OS X 10_15_7')
  const post = async (agent: string, path: string, body: object) =>
    (await fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': agent }, body: JSON.stringify(body) })).status
  const send = (agent: string, text: string, session?: string) => post(agent, `/api/chats/${thread}/messages`, { key: text, text, session })
  await send(mac, 'mac')
  await send(iphone.replace('iPhone; CPU iPhone OS', 'iPad; CPU OS'), 'ipad')
  await send(iphone, 'iphone')
  await send(chrome('Linux; Android 10; K', ' Mobile'), 'android')
  await send(chrome('Linux; Android 10; K'), 'tablet')
  expect(await send(iphone, 'waited', 's1')).toBe(503)
  threads = { s1: thread }
  expect(await send(iphone, 'waited', 's1')).toBe(200)
  const merge = (agent: string, need: string) => post(agent, `/api/chats/${thread}/act`, { key: need, act: { kind: 'merge', need, sha: 'a'.repeat(40), base: 'main', url: 'https://github.com/o/r/pull/1', failed: false, open: 0 } })
  await merge(iphone, 'merged on the phone')
  await merge(mac, 'merged on the mac')
  await post('BackgroundShortcutRunner/3607.0.2 CFNetwork/3826.500.131 Darwin/24.5.0', '/api/brief/tell', { name: 'main', text: 'spoken', key: 'v' })
  expect(heard).toEqual([['mac', 'computer'], ['ipad', 'computer'], ['iphone', 'phone'], ['android', 'phone'], ['tablet', 'computer'], ['waited', 'phone'], ['merged on the phone', 'phone'], ['merged on the mac', 'computer'], ['spoken', 'phone']])
})
