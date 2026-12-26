// One page, two hydras: what is written for one, and what is kept of it, never reaches the other.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startFake } from '../../scripts/web-fake.js'
import { hydraAt, placeOf } from '../hydra.js'

// Guards: the page's own hydra losing what a phone kept before there were others, and two mains, whose chats have one id, sharing a place.
test('each hydra keeps its own under its address, and the first keeps the names it had', () => {
  const home = hydraAt('Home'), work = hydraAt('Work', 'https://work.tail1.ts.net')
  expect([home.key('outbox'), home.key('seen.web-main')] as string[]).toEqual(['hydra.outbox', 'hydra.seen.web-main'])
  expect(work.key('seen.web-main')).not.toBe(home.key('seen.web-main'))
  expect(hydraAt('Office', 'https://work.tail1.ts.net').key('outbox')).toBe(work.key('outbox'))
  const place = (hash: string) => { const { hydra, path } = placeOf(hash, [home, work]); return [hydra.name, path] }
  expect([place('#/s/web-main'), place(work.hash('/s/web-main')), place('#/at/Gone/s/web-main')]).toEqual([['Home', '/s/web-main'], ['Work', '/s/web-main'], ['Home', '']])
})

const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && existsSync(p))
if (!chrome && process.env.CI) throw new Error('no Chrome found: set CHROME')

describe.skipIf(!chrome)('two hydras in a browser', () => {
  type Fake = Awaited<ReturnType<typeof startFake>>
  const profile = mkdtempSync(join(tmpdir(), 'hydra-two-'))
  let home: Fake, work: Fake, shut: Fake, browser: Bun.Subprocess<'ignore', 'ignore', 'pipe'>, socket: WebSocket
  let calls = 0
  const waiting = new Map<number, (result: any) => void>()
  const cdp = (method: string, params: object = {}) => new Promise<any>(done => { waiting.set(++calls, done); socket.send(JSON.stringify({ id: calls, method, params })) })
  const js = async (expression: string) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value
  const until = async (expression: string) => {
    for (let waited = 0; waited < 10_000; waited += 50) { if (await js(expression)) return; await Bun.sleep(50) }
    throw new Error(`never true: ${expression}\n${await js('document.body.innerText')}`)
  }
  /** Works on requests to one hydra only, as when that computer sleeps. */
  const sleep = async (on: boolean) => { await cdp('Network.setBlockedURLs', { urls: on ? [`${work.url}/*`] : [] }) }
  const open = async (hash: string) => { await cdp('Page.navigate', { url: 'about:blank' }); await cdp('Page.navigate', { url: `${home.url}/${hash}` }); await until(`!!document.querySelector('.hydras')`) }
  const send = async (text: string) => {
    // A chat takes the focus once it is drawn: typing before that goes nowhere.
    await until(`document.activeElement.className === 'msgs'`)
    await js(`document.querySelector('textarea').focus()`)
    await cdp('Input.insertText', { text })
    for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }) })
  }
  const choice = `[...document.querySelectorAll('.hydras button')].map(b => b.innerText.replace(/\\s+/g, ' ').trim()).join(' | ')`

  beforeAll(async () => {
    const pages = () => [home.url]
    work = await startFake(0, { pages })
    shut = await startFake(0, { pages, refuses: true })
    home = await startFake(0, { hydras: { Work: work.url, Shut: shut.url } })
    browser = Bun.spawn([chrome!, '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
    let said = ''
    for await (const chunk of browser.stderr) { said += new TextDecoder().decode(chunk); if (/DevTools listening on \S+/.test(said)) break }
    const port = /127\.0\.0\.1:(\d+)/.exec(said)![1]
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
    socket = new WebSocket(tabs.find(p => p.type === 'page')!.webSocketDebuggerUrl)
    await new Promise(done => { socket.onopen = done })
    socket.onmessage = ({ data }) => { const m = JSON.parse(data as string); if (m.id) waiting.get(m.id)!(m.result) }
    await cdp('Runtime.enable')
    await cdp('Network.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 30_000)
  afterAll(async () => {
    socket?.close()
    browser?.kill()
    await browser?.exited
    for (const f of [home, work, shut]) f?.stop()
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  })

  // Guards: a message held for one hydra's main going to the other's, whose chat has the same id; one asleep holding the other up; and a
  // hydra that refuses this device staying in the switch.
  test('a held message goes only to the hydra it was written for, once that one is back', async () => {
    await open('#/home')
    await until(`${choice}.includes('Work')`)
    expect(await js(choice)).not.toContain('Shut')
    await sleep(true)
    await open('#/at/Work/s/web-main')
    await until(`${choice}.includes('Offline')`)
    await send('for work')
    await until(`document.body.innerText.includes('Waiting for signal')`)
    await js(`location.hash = '#/s/web-main'`)
    await until(`!document.body.innerText.includes('for work')`)
    await send('for home')
    await until(`[...document.querySelectorAll('.m.mine')].some(e => e.textContent.includes('for home') && !e.textContent.includes('Sending'))`)
    expect([home.posts, work.posts]).toEqual([[{ thread: 'web-main', text: 'for home' }], []])
    // It wakes after the app was closed and opened again, while Home is the one on screen.
    await open('#/home')
    await sleep(false)
    for (let i = 0; i < 200 && !work.posts.length; i++) await Bun.sleep(50)
    await Bun.sleep(500)
    expect([home.posts, work.posts]).toEqual([[{ thread: 'web-main', text: 'for home' }], [{ thread: 'web-main', text: 'for work' }]])
  }, 40_000)

  // Guards: the files' same-origin rule, or the page's policy, keeping another hydra's pictures out.
  test('a picture sent on the other hydra is drawn', async () => {
    await open('#/at/Work/s/web-otter')
    await fetch(`${work.url}/_fake/files`, { method: 'POST' })
    await until(`document.querySelector('.pic img')?.naturalWidth > 0`)
  }, 20_000)

  // Guards: another version's answer, which this page cannot draw, taking Home down with it.
  test('a hydra whose answers can\'t be drawn takes only itself down', async () => {
    work.broken()
    await open('#/home')
    await until(`document.querySelectorAll('.side .row').length > 3`)
    await Bun.sleep(500)
    expect(await js(`document.querySelectorAll('.side .row').length > 3`)).toBe(true)
  }, 20_000)
})
