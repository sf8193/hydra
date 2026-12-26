// The web server's two doors: this Mac's, and the one Tailscale Serve forwards to, where every request is from another device.
import { afterEach, expect, test } from 'bun:test'
import { webPhone } from '../../cli/web-phone.js'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { WebGateway } from '../../gateways/web.js'
import { exposed, portsOf } from '../../infra/tailscale.js'
import './arm-gate.js'

const NAME = 'mac.tail1.ts.net', LOGIN = 'sam@example.com'
const theirs = { host: NAME, 'tailscale-user-login': LOGIN }
const stops: (() => void)[] = []
afterEach(() => { for (const stop of stops.splice(0)) stop() })

function serve(machine: () => Promise<string | undefined> = async () => NAME) {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const server = startWebServer(web.page, 0, '<p>app</p>', { ...liveDeps, takes: () => true, isThreadId: () => true, spawn: async () => ({ threadId: 't' }) }, { port: 0, login: () => LOGIN, machine })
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
  return { ask, all }
}

// Guards: another device on the network reaching the page, by another login, none, or a name it chose to send.
test('the remote door passes only this machine\'s name with the operator\'s login, on the page, reads, writes and events', async () => {
  const { all, ask } = serve()
  expect(await all('remote', theirs)).toEqual([200, 200, 200, 200])
  expect(await all('remote', { ...theirs, 'tailscale-user-login': 'other@example.com' })).toEqual([403, 403, 403, 403])
  expect(await all('remote', { host: NAME })).toEqual([403, 403, 403, 403])
  expect(await all('remote', { ...theirs, host: 'box.tail1.ts.net' })).toEqual([403, 403, 403, 403])
  // A forged Host: localhost is no way in, the right login included.
  expect(await all('remote', { ...theirs, host: 'localhost' })).toEqual([403, 403, 403, 403])
  expect(await ask('remote', '/api/sessions', { ...theirs, origin: 'https://evil.example' }, true)).toBe(403)
  expect(await ask('remote', '/api/sessions', { ...theirs, origin: `https://${NAME}` }, true)).toBe(200)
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
  expect(await ask('remote', '/api/ended', theirs)).toBe(403)
  name = NAME
  expect(await ask('remote', '/api/ended', theirs)).toBe(200)
})

// Guards: Serve pointed at this Mac's own door, or Funnel on, going unsaid.
test('serving this Mac\'s door, or funnel on the web app, is said loudly', () => {
  const at = 'mac.tail1.ts.net:443'
  const to = (port: number, funnel = false) => portsOf({ Web: { [at]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } }, ...(funnel && { AllowFunnel: { [at]: true } }) })
  expect(exposed(to(7434), 7433, 7434)).toEqual([])
  expect(exposed(to(7433), 7433, 7434)[0]).toContain('asks for no login')
  expect(exposed(to(7434, true), 7433, 7434)[0]).toContain('Funnel is ON')
  expect(exposed(portsOf({ Foreground: { x: { TCP: { '10000': { TCPForward: '127.0.0.1:7433' } } } } }), 7433, 7434)).toHaveLength(1)
})
